// Rehearses the production cutover on a restored copy of a real dump inside a throwaway local cluster
// with production-like roles. Prints counts, timings and statuses only; the dump is read, never copied.
//   bun --no-env-file scripts/migrations/prod-copy-rehearsal.ts --dump <pg_dump custom file>
import { $, SQL } from "bun";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { startTestPostgres } from "../lib/test-postgres";
import { LEGACY_TENANT_TABLES } from "../../src/db/tenant-catalog";
import { CutoverError, runCutover, type CutoverOptions } from "./cutover";
import { removeOwnerBridge, verifyOwnerBridge, applyOwnerBridge } from "./owner-bridge";
import { createOwnedDatabase, createProdLikeRoles, grantBridgeParameter, PROD_LOGIN_ROLE, PROD_OWNER_ROLE, urlAs } from "./prod-like";

const DB = "pidra";
const OWNER_EMAIL = "owner@example.invalid";
/** Conflict targets the legacy code used; each must now be rejected by the planner (no matching unique index). */
const LEGACY_TARGETS: ReadonlyArray<readonly [string, string]> = [
  ["daily_reports", "report_date"], ["raw_items", "message_id"], ["contacts", "identifier"],
  ["rss_feeds", "source_name"], ["source_quality", "source_name"], ["source_daily_scores", "source_name, run_date"],
  ["notification_reads", "notification_key"], ["report_audio", "report_date, chapter_key, variant"],
  ["disabled_skills", "skill_name"], ["enabled_skills", "skill_name"],
  ["newsletter_sender_rules", "match_kind, pattern"], ["context_builder_indexed_items", "source, item_id"],
];
/** Tenant-keyed targets (the shape the realigned code uses); each must resolve to a unique index. */
const TENANT_TARGETS: ReadonlyArray<readonly [string, string]> = [
  ["raw_items", "user_id, message_id"], ["contacts", "user_id, identifier"], ["rss_feeds", "user_id, source_name"],
  ["source_quality", "user_id, source_name"], ["source_daily_scores", "user_id, source_name, run_date"],
  ["notification_reads", "user_id, notification_key"], ["report_audio", "user_id, report_date, chapter_key, variant"],
  ["disabled_skills", "user_id, skill_name"], ["enabled_skills", "user_id, skill_name"],
  ["newsletter_sender_rules", "user_id, match_kind, pattern"], ["context_builder_indexed_items", "user_id, source, item_id"],
  ["user_settings", "user_id"], ["auth_pin", "user_id"], ["email_accounts", "user_id, host, account_user"],
  ["prompt_versions", "user_id, section, version"],
];

const t0 = performance.now();
const stamp = () => `[${((performance.now() - t0) / 1000).toFixed(1)}s]`;
const say = (line: string) => console.log(`${stamp()} ${line}`);
let failures = 0;
const check = (ok: boolean, label: string) => { say(`${ok ? "ok  " : "FAIL"} ${label}`); if (!ok) failures++; };

async function expectError(fn: () => Promise<unknown>): Promise<string | null> {
  try { await fn(); return null; } catch (e) {
    return (e as { errno?: string }).errno ?? (e instanceof CutoverError ? e.message : "error");
  }
}

async function fingerprint(sql: SQL): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const t of [...LEGACY_TENANT_TABLES, "brave_daily_usage"]) {
    const [r] = await sql.unsafe(`SELECT count(*)::int AS n,
      coalesce(sum(hashtextextended((to_jsonb(r) - ARRAY['user_id','scheduled_run_id'])::text, 0)::numeric), 0)::text AS h
      FROM public."${t}" r`);
    out[t] = `${r.n}:${r.h}`;
  }
  return out;
}

async function restore(superuserUrl: string, bin: string, dump: string): Promise<void> {
  const res = await $`${join(bin, "pg_restore")} --no-owner --role=${PROD_OWNER_ROLE} --exit-on-error -d ${urlAs(superuserUrl, "test", DB)} ${dump}`.quiet().nothrow();
  if (res.exitCode !== 0) {
    // Server messages can quote data; keep only the statement class, not the text.
    const lines = res.stderr.toString().split("\n").filter((l) => /^pg_restore: error:/.test(l)).slice(0, 3).map((l) => l.slice(0, 100));
    throw new Error(`pg_restore failed (exit ${res.exitCode}): ${lines.join(" | ")}`);
  }
}

async function smoke(role: string, url: string, ownerId: string, before: Record<string, string>): Promise<void> {
  const sql = new SQL(url, { max: 1 });
  try {
    const [who] = await sql`SELECT current_user AS cu, current_setting('app.user_id', true) AS scope`;
    check(who.cu === PROD_OWNER_ROLE && who.scope === ownerId, `${role}: new connection acts as pidra and is pinned to the owner`);
    const after = await fingerprint(sql);
    const diff = Object.keys(before).filter((t) => before[t] !== after[t]);
    check(diff.length === 0, `${role}: legacy-style reads see identical counts and row content in all ${Object.keys(before).length} tables${diff.length ? ` (differ: ${diff.join(",")})` : ""}`);

    // Inserts that omit user_id must land on the owner; the whole block is rolled back.
    const rolledBack = new Error("rollback");
    const outcome: string[] = [];
    await sql.begin(async (tx) => {
      await tx`INSERT INTO notes (scope, content, source_key) VALUES ('personal', 'smoke', 'smoke:bridge')`;
      await tx`INSERT INTO raw_items (run_date, source_type, source_name, message_id, raw_content)
        VALUES ('2001-01-01', 'newsletter', 'smoke', 'smoke-message', 'smoke')`;
      const [n] = await tx`SELECT user_id = ${ownerId}::uuid AS ok FROM notes WHERE source_key = 'smoke:bridge'`;
      const [r] = await tx`SELECT user_id = ${ownerId}::uuid AS ok FROM raw_items WHERE message_id = 'smoke-message'`;
      outcome.push(`notes:${n?.ok}`, `raw_items:${r?.ok}`);
      await tx`UPDATE notes SET content = 'smoke2' WHERE source_key = 'smoke:bridge'`;
      await tx`DELETE FROM raw_items WHERE message_id = 'smoke-message'`;
      // A write for another account must be refused by RLS, not silently accepted.
      const foreign = await expectError(() => tx.savepoint(async (sp) => {
        await sp`INSERT INTO notes (user_id, scope, content) VALUES (gen_random_uuid(), 'personal', 'foreign')`;
      }));
      outcome.push(`foreign:${foreign}`);
      // Tenant-keyed upsert on the table whose conflict key moved, run twice to take the update path.
      for (const text of ["a", "b"]) {
        await tx`INSERT INTO daily_reports (report_date, full_report) VALUES ('2001-01-02', ${text})
          ON CONFLICT (user_id, report_date) DO UPDATE SET full_report = EXCLUDED.full_report`;
      }
      const [d] = await tx`SELECT full_report AS v, user_id = ${ownerId}::uuid AS ok FROM daily_reports WHERE report_date = '2001-01-02'`;
      outcome.push(`upsert:${d?.v === "b" && d?.ok}`);
      throw rolledBack;
    }).catch((e) => { if (e !== rolledBack) throw e; });
    check(outcome[0] === "notes:true" && outcome[1] === "raw_items:true", `${role}: inserts without user_id land on the owner (notes, raw_items), update and delete work`);
    check(outcome[2] !== "foreign:null", `${role}: an insert for another account is refused (${outcome[2]?.slice(8)})`);
    check(outcome[3] === "upsert:true", `${role}: daily_reports upsert on (user_id, report_date) inserts then updates`);

    // The planner must accept every tenant conflict target and reject every legacy one.
    const bad: string[] = [];
    for (const [t, cols] of TENANT_TARGETS) {
      const err = await expectError(() => sql.begin(async (tx) => {
        await tx.unsafe(`INSERT INTO public."${t}" SELECT * FROM public."${t}" LIMIT 1 ON CONFLICT (${cols}) DO NOTHING`);
        throw rolledBack;
      }).catch((e) => { if (e !== rolledBack) throw e; }));
      if (err !== null) bad.push(`${t}(${err})`);
    }
    check(bad.length === 0, `${role}: ${TENANT_TARGETS.length} tenant ON CONFLICT targets resolve${bad.length ? `; rejected: ${bad.join(", ")}` : ""}`);
    const stillWork: string[] = [];
    for (const [t, cols] of LEGACY_TARGETS) {
      const err = await expectError(() => sql.begin(async (tx) => {
        await tx.unsafe(`INSERT INTO public."${t}" (${cols.split(", ")[0]}) SELECT ${cols.split(", ")[0]} FROM public."${t}" LIMIT 1 ON CONFLICT (${cols}) DO NOTHING`);
        throw rolledBack;
      }).catch((e) => { if (e !== rolledBack) throw e; }));
      if (err === null) stillWork.push(t);
    }
    say(`info legacy-form ON CONFLICT targets rejected by the new layout: ${LEGACY_TARGETS.length - stillWork.length} of ${LEGACY_TARGETS.length}${stillWork.length ? `; still accepted: ${stillWork.join(", ")}` : ""}`);

    // Unscoped sessions must see nothing and an unset scope must not fall back to anything.
    await sql`SELECT set_config('app.user_id', '', false)`;
    let visible = 0;
    for (const t of LEGACY_TENANT_TABLES) if (Number(before[t].split(":")[0]) > 0 && (await sql.unsafe(`SELECT count(*)::int AS n FROM public."${t}"`))[0].n !== 0) visible++;
    check(visible === 0, `${role}: with the scope cleared every legacy table reads 0 rows`);
    const insertUnscoped = await expectError(() => sql.begin(async (tx) => {
      await tx`INSERT INTO notes (scope, content) VALUES ('personal', 'unscoped')`;
    }));
    check(insertUnscoped !== null, `${role}: an insert with the scope cleared is refused (${insertUnscoped})`);
  } finally { await sql.close(); }
}

async function main(): Promise<void> {
  const flag = Bun.argv.indexOf("--dump");
  const dump = flag > 0 ? Bun.argv[flag + 1] : undefined;
  if (!dump || !existsSync(dump) || !statSync(dump).isFile()) throw new Error("Pass --dump <path to a pg_dump custom-format file>");
  const cluster = await startTestPostgres({ template: false });
  try {
    const admin = new SQL(cluster.superuserUrl, { max: 1 });
    await createProdLikeRoles(admin);
    await createOwnedDatabase(admin, DB);
    say(`cluster up; restoring ${(statSync(dump).size / 1048576).toFixed(0)} MB dump as ${PROD_OWNER_ROLE}`);
    await restore(cluster.superuserUrl, cluster.binDir, dump);
    const probe = new SQL(urlAs(cluster.superuserUrl, "test", DB), { max: 1 });
    const [own] = await probe`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname IN ('public','drizzle') AND tableowner <> ${PROD_OWNER_ROLE}`;
    check(own.n === 0, "restored tables are all owned by the non-superuser owner role");
    say("restored");

    const login = new SQL(urlAs(cluster.superuserUrl, PROD_LOGIN_ROLE, DB), { max: 1 });
    const options: CutoverOptions = {
      expectDb: DB, expectUser: PROD_OWNER_ROLE, expectSessionUser: PROD_LOGIN_ROLE, ownerEmail: OWNER_EMAIL,
      bridgeRoles: [PROD_OWNER_ROLE, PROD_LOGIN_ROLE], skip: [5], dryRun: true, dropNotesSourceKeyIndex: true, log: (l) => say(`  ${l}`),
    };
    const quiet = { ...options, log: () => {} };
    check(await expectError(() => runCutover(login, { ...quiet, expectDb: "wrong" })) !== null, "wrong --expect-db refused");
    check(await expectError(() => runCutover(login, { ...quiet, skip: [] })) !== null, "a cutover that does not skip 0005 is refused");
    const drift = await expectError(() => runCutover(login, { ...quiet, dropNotesSourceKeyIndex: false }));
    check(typeof drift === "string" && drift.includes("notes_source_key_idx"), "the hand-applied notes_source_key_idx is refused unless explicitly reviewed");
    const noGrant = await expectError(() => runCutover(login, quiet));
    check(typeof noGrant === "string" && noGrant.includes("GRANT SET ON PARAMETER"), "without the one-time superuser GRANT the cutover refuses before changing anything");
    await grantBridgeParameter(admin);

    const pre = new SQL(urlAs(cluster.superuserUrl, PROD_OWNER_ROLE, DB), { max: 1 });
    const before = await fingerprint(pre);
    await pre.close();
    say("fingerprinted legacy tables");

    let t = performance.now();
    say("dry run:");
    await runCutover(login, options);
    say(`dry run took ${((performance.now() - t) / 1000).toFixed(1)}s`);
    const [state] = await probe`SELECT to_regclass('public.users') IS NULL AS no_users, to_regclass('public.schema_migrations') IS NULL AS no_ledger,
      (SELECT count(*)::int FROM pg_db_role_setting WHERE setconfig::text LIKE '%app.user_id%') AS role_settings,
      (SELECT count(*)::int FROM pg_attribute WHERE attname = 'user_id' AND attrelid = 'public.notes'::regclass) AS user_id_cols`;
    check(state.no_users && state.no_ledger && state.role_settings === 0 && state.user_id_cols === 0, "dry run left the database untouched");

    t = performance.now();
    say("apply:");
    const report = await runCutover(login, { ...options, dryRun: false });
    say(`apply took ${((performance.now() - t) / 1000).toFixed(1)}s, committed=${report.committed}`);
    check(report.committed && report.applied.length === 12 && report.skipped.length === 2, "applied 12 migrations, skipped 0005 and 0014");
    const second = await expectError(() => runCutover(login, { ...quiet, dryRun: false }));
    check(typeof second === "string" && second.includes("already exists"), "a second cutover is refused");
    const [nine] = await probe`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = 'pidra_auth'`;
    check(nine.n === 0, "migration 0005 left no objects behind (0006-0013 applied without it)");
    const [ext] = await probe`SELECT count(*)::int AS n FROM pg_extension WHERE extname = 'btree_gin'`;
    say(`info btree_gin installed by 0006: ${ext.n === 1}`);

    for (const role of [PROD_OWNER_ROLE, PROD_LOGIN_ROLE]) await smoke(role, urlAs(cluster.superuserUrl, role, DB), report.ownerId, before);

    // Forced RLS also binds pg_dump: row_security=off (its default) errors for a table owner without BYPASSRLS.
    const dumpAs = async (role: string, extra: string[]) => {
      const u = new URL(cluster.superuserUrl);
      const res = await $`${join(cluster.binDir, "pg_dump")} -h ${u.hostname} -p ${u.port} -U ${role} -t public.notes -Fc --no-sync -f /dev/null ${extra} ${DB}`.quiet().nothrow();
      return `${res.exitCode}${res.exitCode ? ` (${res.stderr.toString().split("\n")[0].slice(0, 120)})` : ""}`;
    };
    say(`info pg_dump as ${PROD_OWNER_ROLE}: default exit ${await dumpAs(PROD_OWNER_ROLE, [])}; --enable-row-security exit ${await dumpAs(PROD_OWNER_ROLE, ["--enable-row-security"])}`);

    const problems = await verifyOwnerBridge(login, report.ownerId, options.bridgeRoles);
    check(problems.length === 0, "verifyOwnerBridge clean after apply");
    await removeOwnerBridge(login, options.bridgeRoles);
    check((await verifyOwnerBridge(login, report.ownerId, options.bridgeRoles)).length === 3, "removeOwnerBridge drops defaults and role settings");
    await applyOwnerBridge(login, report.ownerId, options.bridgeRoles);
    check((await verifyOwnerBridge(login, report.ownerId, options.bridgeRoles)).length === 0, "applyOwnerBridge restores them (idempotent round trip)");
    await probe.close(); await login.close(); await admin.close();
  } finally {
    await cluster.stop();
    say("cluster torn down");
  }
}

try { await main(); }
catch (err) {
  console.error(err instanceof CutoverError || (err instanceof Error && err.constructor === Error) ? err.message : "Prod-copy rehearsal failed");
  process.exitCode = 1;
}
if (failures) { console.error(`${failures} check(s) failed`); process.exitCode = 1; } else if (!process.exitCode) say("all checks passed");
