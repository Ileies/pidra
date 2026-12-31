// The production cutover and the owner bridge against a legacy-shaped database owned by a non-superuser,
// with production-like roles. Needs the harness superuser, so it is a tenant-layout test only.
import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CutoverError, maskEmail, parseCutoverArgs, runCutover, type CutoverOptions } from "../scripts/migrations/cutover";
import { applyOwnerBridge, bridgeState, removeOwnerBridge, verifyOwnerBridge } from "../scripts/migrations/owner-bridge";
import { parseRemoveBridgeArgs, runRemoveBridge, type RemoveBridgeOptions } from "../scripts/migrations/remove-bridge";
import { createOwnedDatabase, createProdLikeRoles, grantBridgeParameter, loadAsOwner, uniqueProdRoles, urlAs, type ProdRoles } from "../scripts/migrations/prod-like";
import { assertThrowawayUrl } from "../scripts/lib/test-postgres";
import { LEGACY_TENANT_TABLES } from "../src/db/tenant-catalog";

const superuserUrl = process.env.PIDRA_TEST_SUPERUSER_URL ?? process.env.PIDRA_TEST_DATABASE_URL ?? "";
assertThrowawayUrl(superuserUrl);
const admin = new SQL(superuserUrl, { max: 2 });
const fixtureDdl = await Bun.file(new URL("../scripts/migrations/fixtures/legacy-f30ceeb.sql", import.meta.url)).text();
const fixtureRows = await Bun.file(new URL("./fixtures/legacy-ownership-rows.sql", import.meta.url)).text();
const cleanups: Array<() => Promise<void>> = [];
afterAll(async () => {
  for (const c of cleanups.reverse()) await c().catch(() => {});
  await admin.close();
});

interface Env { db: string; roles: ProdRoles; su: SQL; login: SQL; options: CutoverOptions; urlFor(role: string): string }

/** A legacy-shaped database owned by a non-superuser, with the one-time superuser grant optionally withheld. */
async function fresh(opts: { grant?: boolean; rows?: boolean; prepare?: (su: SQL) => Promise<void> } = {}): Promise<Env> {
  const roles = uniqueProdRoles();
  const db = `t_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  await createProdLikeRoles(admin, { roles });
  if (opts.grant !== false) await grantBridgeParameter(admin, [roles.owner, roles.login]);
  await createOwnedDatabase(admin, db, "template0", roles.owner);
  const su = new SQL(urlAs(superuserUrl, "test", db), { max: 1 });
  await loadAsOwner(su, fixtureDdl, roles.owner);
  if (opts.rows !== false) await su.unsafe(fixtureRows);
  await opts.prepare?.(su);
  const login = new SQL(urlAs(superuserUrl, roles.login, db), { max: 1 });
  cleanups.push(async () => {
    await login.close(); await su.close();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    for (const r of [roles.login, roles.owner]) {
      await admin.unsafe(`REVOKE SET ON PARAMETER app.user_id FROM ${r}`).catch(() => {});
      await admin.unsafe(`DROP ROLE IF EXISTS ${r}`).catch(() => {});
    }
  });
  const options: CutoverOptions = {
    expectDb: db, expectUser: roles.owner, expectSessionUser: roles.login, ownerEmail: "owner@example.invalid",
    bridgeRoles: [roles.owner, roles.login], skip: [5], dryRun: false, log: () => {},
  };
  return { db, roles, su, login, options, urlFor: (role) => urlAs(superuserUrl, role, db) };
}

/** What a failed or dry cutover must leave exactly as it was. */
async function shape(su: SQL, roles: ProdRoles) {
  const [r] = await su`SELECT to_regclass('public.users') IS NULL AS no_users, to_regclass('public.schema_migrations') IS NULL AS no_ledger,
    to_regclass('public.jobs') IS NULL AS no_jobs,
    (SELECT count(*)::int FROM pg_attribute WHERE attname = 'user_id' AND attrelid = 'public.notes'::regclass AND NOT attisdropped) AS user_id_cols,
    (SELECT count(*)::int FROM pg_class WHERE relrowsecurity AND relnamespace = 'public'::regnamespace) AS rls_tables,
    (SELECT count(*)::int FROM pg_db_role_setting s JOIN pg_roles ro ON ro.oid = s.setrole WHERE ro.rolname IN (${roles.owner}, ${roles.login}) AND s.setconfig::text LIKE '%app.user_id%') AS bridged,
    (SELECT count(*)::int FROM pg_constraint WHERE conname = 'daily_reports_report_date_key') AS old_key`;
  return r;
}
const untouched = { no_users: true, no_ledger: true, no_jobs: true, user_id_cols: 0, rls_tables: 0, bridged: 0, old_key: 1 };
const refusal = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { expect(e).toBeInstanceOf(CutoverError); return (e as Error).message; } };

describe("cutover", () => {
  test("dry run reports the plan and counts and leaves the database untouched", async () => {
    const env = await fresh();
    const lines: string[] = [];
    const report = await runCutover(env.login, { ...env.options, dryRun: true, log: (l) => lines.push(l) });
    expect(report.committed).toBe(false);
    expect(report.before.daily_reports).toBe(30);
    expect(report.after).toEqual(report.before);
    expect(lines.join("\n")).toContain("DRY RUN");
    expect(lines.join("\n")).not.toContain("owner@example.invalid");
    expect(await shape(env.su, env.roles)).toEqual(untouched);
  });

  test("apply commits, skips 0005 on the record, and legacy connections stay usable as the owner", async () => {
    const env = await fresh();
    const report = await runCutover(env.login, env.options);
    expect(report.committed).toBe(true);
    expect(report.applied.length).toBe(23);
    expect(report.skipped).toEqual(["0005_single_session_lookup.sql", "0014_account_lookup.sql"]);
    const ledger = await env.su`SELECT version FROM schema_migrations ORDER BY version`;
    expect(ledger.map((r) => r.version)).toEqual([1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
    const skips = await env.su`SELECT version FROM schema_migration_skips ORDER BY version`;
    expect(skips.map((r) => r.version)).toEqual([5, 14]);
    expect((await env.su`SELECT 1 FROM pg_namespace WHERE nspname = 'pidra_auth'`).length).toBe(0);
    expect(await verifyOwnerBridge(env.su, report.ownerId, env.options.bridgeRoles)).toEqual([]);

    for (const role of [env.roles.owner, env.roles.login]) {
      const legacy = new SQL(env.urlFor(role), { max: 1 });
      try {
        expect((await legacy`SELECT current_setting('app.user_id') AS v`)[0].v).toBe(report.ownerId);
        expect((await legacy`SELECT count(*)::int AS n FROM daily_reports`)[0].n).toBe(30);
        const undo = new Error("undo");
        await legacy.begin(async (tx) => {
          await tx`INSERT INTO notes (scope, content) VALUES ('personal', 'bridge')`;
          expect((await tx`SELECT user_id FROM notes WHERE content = 'bridge'`)[0].user_id).toBe(report.ownerId);
          throw undo;
        }).catch((e) => { if (e !== undo) throw e; });
        expect((await legacy`SELECT count(*)::int AS n FROM notes WHERE content = 'bridge'`)[0].n).toBe(0);
        await legacy`SELECT set_config('app.user_id', '', false)`;
        expect((await legacy`SELECT count(*)::int AS n FROM daily_reports`)[0].n).toBe(0);
      } finally { await legacy.close(); }
    }
  });

  test("refuses a wrong database name, wrong identities, a superuser and a missing explicit skip", async () => {
    const env = await fresh();
    expect(await refusal(runCutover(env.login, { ...env.options, expectDb: "somewhere_else" }))).toContain("not the expected");
    expect(await refusal(runCutover(env.login, { ...env.options, expectUser: "pidra" }))).toContain("current_user");
    expect(await refusal(runCutover(env.login, { ...env.options, expectSessionUser: "ileies" }))).toContain("session_user");
    expect(await refusal(runCutover(env.login, { ...env.options, skip: [] }))).toContain("--skip=5");
    expect(await refusal(runCutover(env.login, { ...env.options, skip: [5, 6] }))).toContain("Only migrations 5 and 14");
    const root = new SQL(urlAs(superuserUrl, "test", env.db), { max: 1 });
    try {
      expect(await refusal(runCutover(root, { ...env.options, expectUser: "test", expectSessionUser: "test" }))).toContain("superuser");
    } finally { await root.close(); }
    expect(await shape(env.su, env.roles)).toEqual(untouched);
  });

  test("refuses when the tenant layout already exists and when a pipeline run is still running", async () => {
    const env = await fresh();
    await env.su`UPDATE pipeline_runs SET status = 'running'`;
    expect(await refusal(runCutover(env.login, env.options))).toContain("still running");
    expect(await shape(env.su, env.roles)).toEqual(untouched);
    await env.su`UPDATE pipeline_runs SET status = 'completed'`;
    await runCutover(env.login, env.options);
    expect(await refusal(runCutover(env.login, env.options))).toContain("already exists");
  });

  test("refuses without the one-time superuser parameter grant and names the statement", async () => {
    const env = await fresh({ grant: false });
    const message = await refusal(runCutover(env.login, env.options));
    expect(message).toContain(`GRANT SET ON PARAMETER app.user_id TO ${env.roles.owner}`);
    expect(await shape(env.su, env.roles)).toEqual(untouched);
  });

  test("a failing post-check rolls back every migration, the owner row, the ledger and the bridge", async () => {
    const env = await fresh();
    const dir = await mkdtemp(join(tmpdir(), "pidra-cutover-"));
    try {
      await cp(new URL("../migrations", import.meta.url), dir, { recursive: true });
      await writeFile(join(dir, "0026_sabotage.sql"), "ALTER TABLE public.notes DISABLE ROW LEVEL SECURITY;\n");
      const message = await refusal(runCutover(env.login, { ...env.options, migrationsDir: dir }));
      expect(message).toContain("Post-check failed");
      expect(message).toContain("forced row security");
      expect(await shape(env.su, env.roles)).toEqual(untouched);
      // Nothing from the failed attempt blocks a correct run.
      expect((await runCutover(env.login, env.options)).committed).toBe(true);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a failing migration reports only its name and SQLSTATE and rolls back", async () => {
    const env = await fresh();
    const dir = await mkdtemp(join(tmpdir(), "pidra-cutover-"));
    try {
      await cp(new URL("../migrations", import.meta.url), dir, { recursive: true });
      await writeFile(join(dir, "0026_broken.sql"), "SELECT 1 / 0 AS secret_value_marker;\n");
      const message = await refusal(runCutover(env.login, { ...env.options, migrationsDir: dir }));
      expect(message).toContain("0026_broken.sql");
      expect(message).toContain("SQLSTATE 22012");
      expect(message).not.toContain("secret_value_marker");
      expect(await shape(env.su, env.roles)).toEqual(untouched);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("production drift: older constraint names, a duplicate foreign key and the global notes index", async () => {
    const env = await fresh({
      prepare: async (su) => {
        await su`ALTER TABLE daily_reports RENAME CONSTRAINT daily_reports_report_date_key TO daily_reports_report_date_unique`;
        await su`ALTER TABLE note_loads RENAME CONSTRAINT note_loads_note_id_notes_id_fkey TO note_loads_note_id_fkey`;
        await su`ALTER TABLE context_builder_indexed_items ADD CONSTRAINT cb_items_dup_fkey FOREIGN KEY (run_id) REFERENCES context_builder_runs(id)`;
        await su`CREATE UNIQUE INDEX notes_source_key_idx ON notes (source_key) WHERE source_key IS NOT NULL`;
      },
    });
    expect(await refusal(runCutover(env.login, env.options))).toContain("notes_source_key_idx");
    const report = await runCutover(env.login, { ...env.options, dropNotesSourceKeyIndex: true });
    expect(report.committed).toBe(true);
    expect((await env.su`SELECT 1 FROM pg_class WHERE relname = 'notes_source_key_idx'`).length).toBe(0);
    expect((await env.su`SELECT 1 FROM pg_constraint WHERE conname = 'cb_items_dup_fkey'`).length).toBe(0);
  });
});

describe("owner bridge", () => {
  test("apply, verify, remove and re-apply are idempotent and exact", async () => {
    const env = await fresh();
    const { ownerId } = await runCutover(env.login, env.options);
    const roles = env.options.bridgeRoles;
    expect(await verifyOwnerBridge(env.login, ownerId, roles)).toEqual([]);
    await applyOwnerBridge(env.login, ownerId, roles);
    expect(await verifyOwnerBridge(env.login, ownerId, roles)).toEqual([]);

    await removeOwnerBridge(env.login, roles);
    await removeOwnerBridge(env.login, roles);
    const problems = await verifyOwnerBridge(env.login, ownerId, roles);
    expect(problems.length).toBe(1 + roles.length);
    expect(problems[0]).toContain(`${LEGACY_TENANT_TABLES[0]}`);
    const [left] = await env.su`SELECT count(*)::int AS n FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
      WHERE a.attname = 'user_id' AND d.adrelid = 'public.notes'::regclass`;
    expect(left.n).toBe(0);

    await applyOwnerBridge(env.login, ownerId, roles);
    expect(await verifyOwnerBridge(env.login, ownerId, roles)).toEqual([]);
  });

  test("a failing apply leaves defaults and role settings as they were", async () => {
    const env = await fresh();
    const { ownerId } = await runCutover(env.login, env.options);
    await removeOwnerBridge(env.login, env.options.bridgeRoles);
    const stranger = uniqueProdRoles().owner;
    await admin.unsafe(`CREATE ROLE ${stranger} NOLOGIN`);
    cleanups.push(async () => { await admin.unsafe(`DROP ROLE ${stranger}`); });
    await expect(applyOwnerBridge(env.login, ownerId, [env.roles.owner, stranger])).rejects.toThrow("superuser must first run");
    expect((await verifyOwnerBridge(env.login, ownerId, [env.roles.owner])).length).toBe(2);
    await expect(applyOwnerBridge(env.login, ownerId, [env.roles.owner, "nosuchrole"])).rejects.toThrow("does not exist");
    expect((await verifyOwnerBridge(env.login, ownerId, [env.roles.owner])).length).toBe(2);
  });

  test("refuses invalid inputs, an unknown owner, another owner's pinning and a bypassing role", async () => {
    const env = await fresh();
    const { ownerId } = await runCutover(env.login, env.options);
    const roles = env.options.bridgeRoles;
    await expect(applyOwnerBridge(env.login, "not-a-uuid", roles)).rejects.toThrow("UUID");
    await expect(applyOwnerBridge(env.login, ownerId, [])).rejects.toThrow("non-empty");
    await expect(applyOwnerBridge(env.login, ownerId, ["Bad-Role"])).rejects.toThrow("lowercase");
    await expect(applyOwnerBridge(env.login, ownerId, ["a", "a"])).rejects.toThrow("distinct");
    await expect(applyOwnerBridge(env.login, crypto.randomUUID(), roles)).rejects.toThrow("active user");
    await expect(applyOwnerBridge(env.login, crypto.randomUUID(), roles)).rejects.not.toThrow("SELECT");
    await expect(applyOwnerBridge(env.login, ownerId, ["test"])).rejects.toThrow("bypasses row security");
  });
});

describe("arguments and output", () => {
  test("masks the owner email and parses only explicit, complete arguments", () => {
    expect(maskEmail("someone@example.invalid")).toBe("s***@e***.invalid");
    const base = ["--expect-db", "pidra", "--owner-email", "a@b.invalid", "--bridge-roles", "pidra,ileies", "--skip=5"];
    const ok = parseCutoverArgs([...base, "--dry-run"], { CUTOVER_DATABASE_URL: "postgres://x/y" });
    expect(ok.options).toMatchObject({ expectDb: "pidra", expectUser: "pidra", expectSessionUser: "pidra", skip: [5], dryRun: true, bridgeRoles: ["pidra", "ileies"] });
    expect(() => parseCutoverArgs([...base], { CUTOVER_DATABASE_URL: "postgres://x/y" })).toThrow("exactly one");
    expect(() => parseCutoverArgs([...base, "--dry-run", "--apply"], { CUTOVER_DATABASE_URL: "postgres://x/y" })).toThrow("exactly one");
    expect(() => parseCutoverArgs([...base, "--dry-run"], {})).toThrow("CUTOVER_DATABASE_URL");
    expect(() => parseCutoverArgs(["--dry-run", "--owner-email", "a@b.invalid", "--bridge-roles", "x"], { CUTOVER_DATABASE_URL: "u" })).toThrow("--expect-db");
    expect(() => parseCutoverArgs([...base, "--dry-run", "--url", "x"], { CUTOVER_DATABASE_URL: "u" })).toThrow("Unknown");
  });
});

describe("remove-bridge", () => {
  /** A cut-over database with the bridge on, like production today, and the options to remove it. */
  async function bridged() {
    const env = await fresh();
    const { ownerId } = await runCutover(env.login, env.options);
    const options: RemoveBridgeOptions = {
      expectDb: env.db, expectUser: env.roles.owner, expectSessionUser: env.roles.login, ownerId,
      bridgeRoles: env.options.bridgeRoles, dryRun: false, log: () => {},
    };
    return { env, ownerId, options };
  }
  const failure = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return (e as Error).message; } };
  const scoped = async (env: Env, ownerId: string) => env.su.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${ownerId}, true)`;
    return (await tx`SELECT count(*)::int AS n FROM daily_reports`)[0].n;
  });

  test("dry run reports and rolls back, apply drops defaults and pins, and a second run does nothing", async () => {
    const { env, ownerId, options } = await bridged();
    const lines: string[] = [];
    const dry = await runRemoveBridge(env.login, { ...options, dryRun: true, log: (l) => lines.push(l) });
    expect(dry).toMatchObject({ committed: false, changed: true });
    expect(lines.join("\n")).toContain("DRY RUN");
    expect(await verifyOwnerBridge(env.su, ownerId, options.bridgeRoles)).toEqual([]);

    const done = await runRemoveBridge(env.login, options);
    expect(done).toMatchObject({ committed: true, changed: true });
    expect(done.counts.daily_reports).toBe(30);
    const state = await bridgeState(env.su, options.bridgeRoles);
    expect(state).toEqual({ tables: [], pinned: {} });
    expect(await scoped(env, ownerId)).toBe(30);

    // A fresh connection is no longer pinned: it sees no rows and cannot insert without naming an account.
    const next = new SQL(env.urlFor(env.roles.login), { max: 1 });
    try {
      expect((await next`SELECT coalesce(current_setting('app.user_id', true), '') AS v`)[0].v).toBe("");
      expect((await next`SELECT count(*)::int AS n FROM daily_reports`)[0].n).toBe(0);
      expect(await failure(next`INSERT INTO notes (scope, content) VALUES ('personal', 'x')`)).not.toBeNull();
    } finally { await next.close(); }

    expect(await runRemoveBridge(env.login, options)).toMatchObject({ committed: false, changed: false });
  });

  test("refuses another owner id, a running pipeline, the wrong database and a missing grant, changing nothing", async () => {
    const { env, ownerId, options } = await bridged();
    const intact = async () => expect(await verifyOwnerBridge(env.su, ownerId, options.bridgeRoles)).toEqual([]);
    expect(await failure(runRemoveBridge(env.login, { ...options, ownerId: crypto.randomUUID() }))).toContain("different account");
    expect(await failure(runRemoveBridge(env.login, { ...options, expectDb: "wrong" }))).toContain("not the expected");
    expect(await failure(runRemoveBridge(env.login, { ...options, ownerId: "nope" }))).toContain("UUID");
    await env.su`UPDATE pipeline_runs SET status = 'running' WHERE id = (SELECT id FROM pipeline_runs LIMIT 1)`.catch(() => {});
    const running = (await env.su`SELECT count(*)::int AS n FROM pipeline_runs WHERE status = 'running'`)[0].n;
    if (running > 0) expect(await failure(runRemoveBridge(env.login, options))).toContain("still running");
    await intact();
    await env.su`UPDATE pipeline_runs SET status = 'completed' WHERE status = 'running'`;
    for (const r of [env.roles.login, env.roles.owner]) await admin.unsafe(`REVOKE SET ON PARAMETER app.user_id FROM ${r}`);
    expect(await failure(runRemoveBridge(env.login, options))).toContain("superuser must first run");
    await intact();
  });

  test("parses only explicit, complete arguments", () => {
    const base = ["--expect-db", "pidra", "--owner-id", crypto.randomUUID(), "--bridge-roles", "pidra,ileies"];
    const ok = parseRemoveBridgeArgs([...base, "--dry-run"], { REMOVE_BRIDGE_DATABASE_URL: "postgres://x/y" });
    expect(ok.options).toMatchObject({ expectDb: "pidra", expectUser: "pidra", expectSessionUser: "pidra", dryRun: true, bridgeRoles: ["pidra", "ileies"] });
    expect(() => parseRemoveBridgeArgs(base, { REMOVE_BRIDGE_DATABASE_URL: "u" })).toThrow("exactly one");
    expect(() => parseRemoveBridgeArgs([...base, "--dry-run"], {})).toThrow("REMOVE_BRIDGE_DATABASE_URL");
    expect(() => parseRemoveBridgeArgs(["--dry-run", "--bridge-roles", "x", "--owner-id", "y"], { REMOVE_BRIDGE_DATABASE_URL: "u" })).toThrow("--expect-db");
    expect(() => parseRemoveBridgeArgs([...base, "--dry-run", "--url", "x"], { REMOVE_BRIDGE_DATABASE_URL: "u" })).toThrow("Unknown");
  });
});
