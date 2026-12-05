// Rehearses the owner-bridge removal on a restored copy of the LIVE database (tenant layout, bridge on) inside a
// throwaway local cluster with production-like roles, then runs real application code against the bridgeless copy.
// Prints counts, timings and statuses only; the dump is read, never copied.
//   bun --no-env-file scripts/migrations/remove-bridge-rehearsal.ts --dump <pg_dump custom file, taken with --enable-row-security>
import { $, SQL } from "bun";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { startTestPostgres } from "../lib/test-postgres";
import { LEGACY_TENANT_TABLES } from "../../src/db/tenant-catalog";
import { bridgeState, verifyOwnerBridge } from "./owner-bridge";
import { createOwnedDatabase, createProdLikeRoles, grantBridgeParameter, PROD_LOGIN_ROLE, PROD_OWNER_ROLE, urlAs } from "./prod-like";
import { runRemoveBridge, type RemoveBridgeOptions } from "./remove-bridge";

const DB = "pidra";
const t0 = performance.now();
const say = (line: string) => console.log(`[${((performance.now() - t0) / 1000).toFixed(1)}s] ${line}`);
let failures = 0;
const check = (ok: boolean, label: string) => { say(`${ok ? "ok  " : "FAIL"} ${label}`); if (!ok) failures++; };
const failure = async (fn: () => Promise<unknown>): Promise<string | null> => { try { await fn(); return null; } catch (e) { return e instanceof Error ? e.message : "error"; } };

/** Row count and content hash per legacy table, ignoring user_id, so before and after compare content only. */
async function fingerprint(sql: SQL, ownerId: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  await sql.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${ownerId}, true)`;
    for (const t of [...LEGACY_TENANT_TABLES, "brave_daily_usage"]) {
      const [r] = await tx.unsafe(`SELECT count(*)::int AS n,
        coalesce(sum(hashtextextended((to_jsonb(r) - ARRAY['user_id','scheduled_run_id'])::text, 0)::numeric), 0)::text AS h
        FROM public."${t}" r`);
      out[t] = `${r.n}:${r.h}`;
    }
  });
  return out;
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
    // COPY into a row-secured table is refused for a role subject to RLS, so the owner may bypass it for the restore only.
    await admin.unsafe(`ALTER ROLE ${PROD_OWNER_ROLE} BYPASSRLS`);
    const res = await $`${join(cluster.binDir, "pg_restore")} --no-owner --role=${PROD_OWNER_ROLE} --exit-on-error -d ${urlAs(cluster.superuserUrl, "test", DB)} ${dump}`.quiet().nothrow();
    await admin.unsafe(`ALTER ROLE ${PROD_OWNER_ROLE} NOBYPASSRLS`);
    if (res.exitCode !== 0) {
      const lines = res.stderr.toString().split("\n").filter((l) => /^pg_restore: error:/.test(l)).slice(0, 3).map((l) => l.slice(0, 100));
      throw new Error(`pg_restore failed (exit ${res.exitCode}): ${lines.join(" | ")}`);
    }
    const probe = new SQL(urlAs(cluster.superuserUrl, "test", DB), { max: 1 });
    const [own] = await probe`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname IN ('public','drizzle') AND tableowner <> ${PROD_OWNER_ROLE}`;
    check(own.n === 0, "restored tables are all owned by the non-superuser owner role");
    const [owner] = await probe`SELECT id FROM public.users WHERE status = 'active'`;
    const ownerId: string = owner.id;

    // The dump carries table defaults but not role settings: pin the roles like the live bridge does.
    await grantBridgeParameter(admin);
    for (const r of [PROD_OWNER_ROLE, PROD_LOGIN_ROLE]) await admin.unsafe(`ALTER ROLE ${r} SET app.user_id = '${ownerId}'`);
    const roles = [PROD_OWNER_ROLE, PROD_LOGIN_ROLE];
    const login = new SQL(urlAs(cluster.superuserUrl, PROD_LOGIN_ROLE, DB), { max: 1 });
    check((await verifyOwnerBridge(login, ownerId, roles)).length === 0, "the restored copy has the bridge on, like production");
    const before = await fingerprint(login, ownerId);
    say(`fingerprinted ${Object.keys(before).length} tables`);

    const options: RemoveBridgeOptions = {
      expectDb: DB, expectUser: PROD_OWNER_ROLE, expectSessionUser: PROD_LOGIN_ROLE, ownerId, bridgeRoles: roles, dryRun: true, log: (l) => say(`  ${l}`),
    };
    const quiet = { ...options, log: () => {} };
    check(await failure(() => runRemoveBridge(login, { ...quiet, expectDb: "wrong" })) !== null, "wrong --expect-db refused");
    check((await failure(() => runRemoveBridge(login, { ...quiet, ownerId: crypto.randomUUID() })))?.includes("different account") === true, "another --owner-id refused");

    let t = performance.now();
    say("dry run:");
    await runRemoveBridge(login, options);
    say(`dry run took ${((performance.now() - t) / 1000).toFixed(1)}s`);
    check((await verifyOwnerBridge(login, ownerId, roles)).length === 0, "dry run left the bridge in place");

    t = performance.now();
    say("apply:");
    const report = await runRemoveBridge(login, { ...options, dryRun: false });
    say(`apply took ${((performance.now() - t) / 1000).toFixed(1)}s, committed=${report.committed}`);
    check(report.committed, "removal committed");
    const left = await bridgeState(login, roles);
    check(left.tables.length === 0 && Object.keys(left.pinned).length === 0, "no default and no role pin left");
    check((await runRemoveBridge(login, { ...quiet, dryRun: false })).changed === false, "a second run changes nothing");

    // New connections are no longer pinned: same content when scoped, nothing when not, no insert without an account.
    for (const role of roles) {
      const sql = new SQL(urlAs(cluster.superuserUrl, role, DB), { max: 1 });
      try {
        const [who] = await sql`SELECT coalesce(current_setting('app.user_id', true), '') AS scope`;
        check(who.scope === "", `${role}: a new connection carries no account`);
        let visible = 0;
        for (const t of LEGACY_TENANT_TABLES) if (Number(before[t].split(":")[0]) > 0 && (await sql.unsafe(`SELECT count(*)::int AS n FROM public."${t}"`))[0].n !== 0) visible++;
        check(visible === 0, `${role}: unscoped reads see 0 rows in every legacy table`);
        const insert = await failure(() => sql`INSERT INTO notes (scope, content) VALUES ('personal', 'unscoped')`);
        check(insert !== null, `${role}: an insert without an account is refused`);
        const after = await fingerprint(sql, ownerId);
        const diff = Object.keys(before).filter((k) => before[k] !== after[k]);
        check(diff.length === 0, `${role}: scoped to the owner, all ${Object.keys(before).length} tables have identical counts and content${diff.length ? ` (differ: ${diff.join(",")})` : ""}`);
      } finally { await sql.close(); }
    }

    // Real application code, as the workstation login, against the bridgeless copy of real data.
    process.env.DATABASE_URL = urlAs(cluster.superuserUrl, PROD_LOGIN_ROLE, DB);
    const { requireTenantId } = await import("../../src/db/tenant-id");
    const user = requireTenantId(ownerId);
    const notes = await import("../../src/notes/store");
    const settings = await import("../../src/settings/store");
    const longTerm = await import("../../src/pipeline/long-term-context");
    const device = { by: "user" } as const;
    const listed = await notes.listNotes(user, { include: "all" });
    const [{ n: noteRows }] = await probe`SELECT count(*)::int AS n FROM public.notes`;
    check(listed.length === noteRows, `listNotes sees all ${noteRows} notes of the owner`);
    const made = await notes.createNote(user, { content: "rehearsal note", scope: "personal" }, device);
    await notes.updateNote(user, made.id, { content: "rehearsal note edited" }, device);
    check((await notes.getNote(user, made.id))?.content === "rehearsal note edited", "createNote, updateNote and getNote work without the bridge");
    check((await settings.loadSettings(user)).uiLanguage.length > 0, "loadSettings reads the owner's settings");
    const context = await longTerm.loadLongTermContext(user);
    check(!context.problem, "loadLongTermContext finds the owner's completed Context Builder run");
    const stranger = requireTenantId(crypto.randomUUID());
    check((await notes.listNotes(stranger, { include: "all" })).length === 0, "an account without data sees no notes");
    await login.close(); await probe.close(); await admin.close();
  } finally {
    await cluster.stop();
    say("cluster torn down");
  }
}

try { await main(); }
catch (err) {
  console.error(err instanceof Error && err.constructor === Error ? err.message : "Remove-bridge rehearsal failed");
  process.exitCode = 1;
}
if (failures) { console.error(`${failures} check(s) failed`); process.exitCode = 1; } else if (!process.exitCode) say("all checks passed");
