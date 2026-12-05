// Production owner-bridge removal: one transaction that drops the legacy `user_id` defaults and the role-level
// `app.user_id` pins, then proves row security still scopes every table and no data moved. Run it only after the
// explicit-account code is deployed and one scheduled pipeline run succeeded on it.
//
//   REMOVE_BRIDGE_DATABASE_URL=postgres://... bun --no-env-file scripts/migrations/remove-bridge.ts \
//     --expect-db pidra --expect-user pidra --expect-session-user ileies --owner-id <uuid> \
//     --bridge-roles pidra,ileies (--dry-run | --apply)
//
// Rollback is `applyOwnerBridge` (owner-bridge.ts) or the pre-removal backup. Output is table names, counts and fixed
// messages only, never row contents, query text or the URL.
import { SQL } from "bun";
import { LEGACY_TENANT_TABLES, SCOPED_TENANT_TABLES } from "../../src/db/tenant-catalog";
import { BridgeError, bridgeState, removeOwnerBridge } from "./owner-bridge";
import { assertProductionConnection, CutoverError } from "./cutover";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLE = /^[a-z][a-z0-9_]{0,62}$/;
const LOCK_KEY: [number, number] = [73482910, 12470]; // same key as the cutover and the fixture runner

/** Every message is fixed text built from table, step or role names. Nothing from the database leaks in. */
export class RemoveBridgeError extends Error {}
class DryRun extends Error { constructor(readonly report: RemoveBridgeReport) { super("dry run"); } }

export interface RemoveBridgeOptions {
  expectDb: string;
  expectUser: string;
  expectSessionUser: string;
  /** The account every role is pinned to now. Refused when a role is pinned to a different one. */
  ownerId: string;
  bridgeRoles: readonly string[];
  dryRun: boolean;
  log?: (line: string) => void;
}
export interface RemoveBridgeReport {
  /** True only when `--apply` committed a change. */
  committed: boolean;
  /** False when the bridge was already gone and nothing was touched. */
  changed: boolean;
  counts: Record<string, number>;
}

const count = async (tx: SQL, table: string): Promise<number> =>
  (await tx.unsafe(`SELECT count(*)::int AS n FROM public."${table}"`))[0].n;

function validate(o: RemoveBridgeOptions): void {
  if (!o.expectDb || !ROLE.test(o.expectUser) || !ROLE.test(o.expectSessionUser)) throw new RemoveBridgeError("Expected database and roles must be given explicitly");
  if (!UUID.test(o.ownerId)) throw new RemoveBridgeError("Owner id must be a UUID");
  if (!o.bridgeRoles.length || !o.bridgeRoles.every((r) => ROLE.test(r))) throw new RemoveBridgeError("Bridge roles must be a list of role names");
}

export async function runRemoveBridge(sql: SQL, o: RemoveBridgeOptions): Promise<RemoveBridgeReport> {
  validate(o);
  const log = o.log ?? ((line: string) => console.log(line));
  let step = "preflight";
  try {
    return await sql.begin("isolation level read committed", async (tx) => {
      await tx`SET LOCAL search_path = public, pg_temp`;
      await tx`SET LOCAL lock_timeout = '15s'`;
      await tx`SET LOCAL statement_timeout = '5min'`;
      await tx`SET LOCAL idle_in_transaction_session_timeout = '10min'`;
      await assertProductionConnection(tx, o);
      const [lock] = await tx`SELECT pg_try_advisory_xact_lock(${LOCK_KEY[0]}, ${LOCK_KEY[1]}) AS ok`;
      if (!lock.ok) throw new RemoveBridgeError("Another cutover or migration holds the advisory lock");
      const [rel] = await tx`SELECT to_regclass('public.users') IS NOT NULL AS users, to_regclass('public.schema_migrations') IS NOT NULL AS ledger`;
      if (!rel.users || !rel.ledger) throw new RemoveBridgeError("The database is not on the tenant layout");

      const before = await bridgeState(tx, o.bridgeRoles);
      log(`Mode: ${o.dryRun ? "DRY RUN (rolled back)" : "APPLY (commits)"}; bridge roles ${o.bridgeRoles.join(",")}`);
      log(`Bridge now: user_id default on ${before.tables.length} of ${LEGACY_TENANT_TABLES.length} legacy tables, ${Object.keys(before.pinned).length} of ${o.bridgeRoles.length} roles pinned`);
      if (Object.values(before.pinned).some((v) => v.toLowerCase() !== o.ownerId.toLowerCase())) {
        throw new RemoveBridgeError("A bridge role is pinned to a different account than --owner-id; refusing");
      }
      if (before.tables.length === 0 && Object.keys(before.pinned).length === 0) {
        log("The bridge is already removed: nothing to do");
        return { committed: false, changed: false, counts: {} };
      }

      // Forced row security hides every row from a connection without a scope, so read and verify as the owner.
      await tx`SELECT set_config('app.user_id', ${o.ownerId}, true)`;
      const [owner] = await tx`SELECT count(*)::int AS n FROM public.users WHERE id = ${o.ownerId}::uuid AND status = 'active'`;
      if (owner.n !== 1) throw new RemoveBridgeError("The owner is not an active account");
      const [running] = await tx`SELECT count(*)::int AS n FROM public.pipeline_runs WHERE status = 'running'`;
      if (running.n !== 0) throw new RemoveBridgeError(`${running.n} pipeline run(s) are still running; wait for them`);
      const [others] = await tx`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`;
      log(`${others.n} other session(s) connected (they keep their old setting until they reconnect)`);
      const counts: Record<string, number> = {};
      for (const t of LEGACY_TENANT_TABLES) counts[t] = await count(tx, t);

      step = "remove bridge";
      await removeOwnerBridge(tx, o.bridgeRoles);
      log(`  dropped the user_id default on ${before.tables.length} tables and the app.user_id setting on ${Object.keys(before.pinned).length} roles`);

      step = "post-checks";
      const problems: string[] = [];
      const left = await bridgeState(tx, o.bridgeRoles);
      if (left.tables.length) problems.push(`a user_id default remains on: ${left.tables.join(", ")}`);
      if (Object.keys(left.pinned).length) problems.push(`roles still pinned: ${Object.keys(left.pinned).join(", ")}`);
      const [meta] = await tx.unsafe(`SELECT
        (SELECT count(*)::int FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
          WHERE c.relname = ANY(ARRAY[${[...LEGACY_TENANT_TABLES, ...SCOPED_TENANT_TABLES, "users"].map((t) => `'${t}'`).join(",")}]::text[])
            AND c.relrowsecurity AND c.relforcerowsecurity) AS forced,
        (SELECT count(*)::int FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
          WHERE a.attname = 'user_id' AND a.attnotnull AND c.relname = ANY(ARRAY[${LEGACY_TENANT_TABLES.map((t) => `'${t}'`).join(",")}]::text[])) AS notnull`);
      if (meta.forced !== LEGACY_TENANT_TABLES.length + SCOPED_TENANT_TABLES.length + 1) problems.push("forced row security is not on every tenant table");
      if (meta.notnull !== LEGACY_TENANT_TABLES.length) problems.push("user_id is nullable on a legacy table");
      for (const t of LEGACY_TENANT_TABLES) {
        const now = await count(tx, t);
        if (now !== counts[t]) problems.push(`row count of ${t} changed (${counts[t]} -> ${now})`);
      }
      // A legacy-style insert that names no account must now be refused (row security 42501 or NOT NULL 23502),
      // not land on the owner. The error must leave the savepoint callback so the savepoint rolls back.
      const outcome = await tx.savepoint(async (sp) => {
        await sp`INSERT INTO public.notes (scope, content) VALUES ('personal', 'remove-bridge probe')`;
      }).then(() => "accepted", (e: { errno?: string }) => e.errno ?? "error");
      if (outcome !== "23502" && outcome !== "42501") problems.push(`an insert without user_id was not refused (${outcome})`);
      if (problems.length) throw new RemoveBridgeError(`Post-check failed, nothing was committed: ${problems.join("; ")}`);
      log("Post-checks passed: no default or pin left, counts equal, forced RLS live, an insert without user_id is refused");

      const report: RemoveBridgeReport = { committed: !o.dryRun, changed: true, counts };
      if (o.dryRun) throw new DryRun(report);
      return report;
    });
  } catch (e) {
    if (e instanceof DryRun) { log("Dry run complete: rolled back, the database is unchanged"); return { ...e.report, committed: false }; }
    if (e instanceof RemoveBridgeError || e instanceof CutoverError || e instanceof BridgeError) throw e;
    const state = (e as { errno?: string }).errno;
    throw new RemoveBridgeError(`Step "${step}" failed${state && /^[0-9A-Z]{5}$/.test(state) ? ` (SQLSTATE ${state})` : ""}; the transaction was rolled back and the database is unchanged`);
  }
}

/** Value-taking flags accept `--flag value` and `--flag=value`. Unknown flags are refused. */
export function parseRemoveBridgeArgs(argv: readonly string[], env: Record<string, string | undefined>): { url: string; options: RemoveBridgeOptions } {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const valued = new Set(["--expect-db", "--expect-user", "--expect-session-user", "--owner-id", "--bridge-roles"]);
  for (let i = 0; i < argv.length; i++) {
    const [name, inline] = argv[i].split(/=(.*)/s, 2);
    if (name === "--dry-run" || name === "--apply") { flags.add(name); continue; }
    if (!valued.has(name) || values.has(name)) throw new RemoveBridgeError(`Unknown or repeated argument ${name}`);
    const value = inline ?? argv[++i];
    if (!value || value.startsWith("--")) throw new RemoveBridgeError(`${name} needs a value`);
    values.set(name, value);
  }
  if (flags.has("--dry-run") === flags.has("--apply")) throw new RemoveBridgeError("Pass exactly one of --dry-run and --apply");
  const url = env.REMOVE_BRIDGE_DATABASE_URL;
  if (!url) throw new RemoveBridgeError("REMOVE_BRIDGE_DATABASE_URL is not set (the target is never read from .env)");
  const need = (n: string) => values.get(n) ?? (() => { throw new RemoveBridgeError(`${n} is required`); })();
  const expectUser = values.get("--expect-user") ?? "pidra";
  return {
    url,
    options: {
      expectDb: need("--expect-db"), expectUser, expectSessionUser: values.get("--expect-session-user") ?? expectUser,
      ownerId: need("--owner-id"), bridgeRoles: need("--bridge-roles").split(",").map((r) => r.trim()), dryRun: flags.has("--dry-run"),
    },
  };
}

if (import.meta.main) {
  let db: SQL | undefined;
  try {
    const { url, options } = parseRemoveBridgeArgs(Bun.argv.slice(2), process.env);
    db = new SQL(url, { max: 1, connectionTimeout: 15 });
    const started = performance.now();
    const report = await runRemoveBridge(db, options);
    const took = `${((performance.now() - started) / 1000).toFixed(1)}s`;
    console.log(report.committed ? `COMMITTED in ${took}` : report.changed ? `ROLLED BACK (dry run) in ${took}` : `NOTHING TO DO (${took})`);
  } catch (err) {
    console.error(err instanceof RemoveBridgeError || err instanceof CutoverError || err instanceof BridgeError ? err.message : "Remove-bridge failed before connecting");
    process.exitCode = 1;
  } finally { await db?.close(); }
}
