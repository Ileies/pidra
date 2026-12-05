// Production cutover: one transaction that moves the live single-owner database onto the tenant layout
// (migrations 0001-0014 minus --skip) and applies the owner bridge. Not the fixture rehearsal.
//
//   CUTOVER_DATABASE_URL=postgres://... bun --no-env-file scripts/migrations/cutover.ts \
//     --expect-db pidra --expect-session-user ileies --owner-email <email> \
//     --bridge-roles pidra,ileies --skip=5 [--drop-notes-source-key-index] (--dry-run | --apply)
// Prerequisite for the bridge, run once by a superuser: GRANT SET ON PARAMETER app.user_id TO pidra, ileies.
//
// Stop every service first: the migrations take ACCESS EXCLUSIVE locks and legacy writers must not race them.
// Output is table names, counts and fixed messages only. Never row contents, query text or the URL.
import { SQL } from "bun";
import { randomUUID } from "node:crypto";
import { LEGACY_TENANT_TABLES, SCOPED_TENANT_TABLES } from "../../src/db/tenant-catalog";
import { applyOwnerBridge, grantStatement, rolesLackingParameterGrant, verifyOwnerBridge } from "./owner-bridge";
import { NormalizeError, normalizeProductionConstraints } from "./prod-normalize";
import { guardedSql, readMigrations } from "./runner";

const ROLE = /^[a-z][a-z0-9_]{0,62}$/;
const LOCK_KEY: [number, number] = [73482910, 12470]; // same key as the fixture runner
/** Only the session lookup may be skipped (0005, and 0014 which builds on its schema and roles):
 * 0006-0013 were checked not to reference pidra_auth or its roles. `--skip=5` implies 14. */
const SKIPPABLE = new Set([5, 14]);
/** Table row counts that must survive untouched: every legacy table plus the platform counter. */
const COUNTED = [...LEGACY_TENANT_TABLES, "brave_daily_usage"] as const;

/** Unique keys the contract stage (0004, 0012) must leave behind: table, ordered key columns. */
const EXPECTED_KEYS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["auth_pin", ["user_id"]], ["user_settings", ["user_id"]],
  ["disabled_skills", ["user_id", "skill_name"]], ["enabled_skills", ["user_id", "skill_name"]],
  ["notification_reads", ["user_id", "notification_key"]],
  ["report_audio", ["user_id", "report_date", "chapter_key", "variant"]],
  ["rss_feeds", ["user_id", "source_name"]], ["source_quality", ["user_id", "source_name"]],
  ["daily_reports", ["user_id", "report_date"]], ["raw_items", ["user_id", "message_id"]],
  ["contacts", ["user_id", "identifier"]], ["source_daily_scores", ["user_id", "source_name", "run_date"]],
  ["context_builder_indexed_items", ["user_id", "source", "item_id"]],
  ["newsletter_sender_rules", ["user_id", "match_kind", "pattern"]],
  ["prompt_versions", ["user_id", "section", "version"]], ["email_accounts", ["user_id", "host", "account_user"]],
  ["notes", ["user_id", "id"]], ["note_loads", ["user_id", "note_id", "step", "run_date"]],
  ["pipeline_runs", ["user_id", "run_date", "id"]],
];
const EXPECTED_PARTIAL_INDEXES = ["prompt_versions_one_active", "notes_owner_source_key_uq", "pipeline_runs_one_running"];

/** Every message is fixed text built from table, step or role names. Nothing from the database leaks in. */
export class CutoverError extends Error {}
class DryRun extends Error { constructor(readonly report: CutoverReport) { super("dry run"); } }

export interface CutoverOptions {
  expectDb: string;
  expectUser: string;
  expectSessionUser: string;
  ownerEmail: string;
  bridgeRoles: readonly string[];
  skip: readonly number[];
  dryRun: boolean;
  /** Production carries a hand-applied global unique index on notes(source_key) that 0004 refuses by design.
   * Reviewed outcome: 0004 replaces it with the per-owner key, and no legacy code targets it in ON CONFLICT. */
  dropNotesSourceKeyIndex?: boolean;
  /** Test seams: the CLI always reads the repository's migrations and mints a random owner id. */
  migrationsDir?: string;
  ownerId?: string;
  log?: (line: string) => void;
}
export interface CutoverReport {
  committed: boolean;
  ownerId: string;
  applied: string[];
  skipped: string[];
  before: Record<string, number>;
  after: Record<string, number>;
}

/** `e***@d***.tld`: enough for the operator to recognise the address, not enough to reproduce it. */
export function maskEmail(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  const dot = domain.lastIndexOf(".");
  return `${local.slice(0, 1)}***@${domain.slice(0, 1)}***${dot > 0 ? domain.slice(dot) : ""}`;
}

const lit = (names: readonly string[]) => {
  if (!names.every((n) => /^[a-z][a-z0-9_]*$/.test(n))) throw new CutoverError("Unsafe identifier in a constant list");
  return `ARRAY[${names.map((n) => `'${n}'`).join(",")}]::text[]`;
};
const count = async (tx: SQL, table: string): Promise<number> =>
  (await tx.unsafe(`SELECT count(*)::int AS n FROM public."${table}"`))[0].n;

function validate(o: CutoverOptions): void {
  if (!o.expectDb || !ROLE.test(o.expectUser) || !ROLE.test(o.expectSessionUser)) throw new CutoverError("Expected database and roles must be given explicitly");
  if (!/^[^\s@\0]+@[^\s@\0]+\.[^\s@\0]+$/.test(o.ownerEmail)) throw new CutoverError("Owner email is not a plausible address");
  if (!o.bridgeRoles.length || !o.bridgeRoles.every((r) => ROLE.test(r))) throw new CutoverError("Bridge roles must be a list of role names");
  if (!o.skip.every((v) => SKIPPABLE.has(v))) throw new CutoverError("Only migrations 5 and 14 may be skipped");
  if (!o.skip.includes(5)) throw new CutoverError("Migration 0005 needs two isolated NOLOGIN roles this cutover cannot create: pass --skip=5 explicitly");
}

/** Connection guard for a real database: exact name and identities, no superuser, no BYPASSRLS, and
 * ownership of every table to be altered. The fixture guard in runner.ts stays fixture-only. */
export async function assertProductionConnection(tx: SQL, o: Pick<CutoverOptions, "expectDb" | "expectUser" | "expectSessionUser">): Promise<number> {
  const [r] = await tx`
    SELECT current_database() AS db, current_user AS cu, session_user AS su,
      current_setting('server_version_num')::int AS ver, pg_catalog.pg_is_in_recovery() AS recovery,
      (SELECT rolsuper OR rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user) AS cu_priv,
      (SELECT rolsuper OR rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = session_user) AS su_priv`;
  if (r.db !== o.expectDb) throw new CutoverError(`Connected database "${r.db}" is not the expected "${o.expectDb}"`);
  if (r.cu !== o.expectUser) throw new CutoverError(`current_user "${r.cu}" is not the expected "${o.expectUser}"`);
  if (r.su !== o.expectSessionUser) throw new CutoverError(`session_user "${r.su}" is not the expected "${o.expectSessionUser}"`);
  if (r.cu_priv !== false || r.su_priv !== false) throw new CutoverError("The connection is a superuser or bypasses row security; refusing");
  if (r.recovery) throw new CutoverError("Connected to a read-only standby");
  if (r.ver < 150000) throw new CutoverError("PostgreSQL 15 or newer is required");
  const [own] = await tx.unsafe(`SELECT count(*)::int AS n FROM pg_catalog.pg_tables
    WHERE schemaname = 'public' AND tablename = ANY(${lit(COUNTED)}) AND tableowner <> current_user`);
  if (own.n !== 0) throw new CutoverError("current_user does not own every application table");
  return r.ver;
}

async function expectedKeysPresent(tx: SQL): Promise<string[]> {
  const bad: string[] = [];
  for (const [table, cols] of EXPECTED_KEYS) {
    const [r] = await tx.unsafe(`SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_index i
      WHERE i.indrelid = 'public.${table}'::regclass AND i.indisunique AND i.indisvalid AND i.indpred IS NULL
        AND i.indnkeyatts = ${cols.length}
        AND ARRAY(SELECT a.attname::text FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
                  JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum ORDER BY k.ord)
            = ${lit(cols)}) AS ok`);
    if (!r.ok) bad.push(`${table}(${cols.join(",")})`);
  }
  const [idx] = await tx.unsafe(`SELECT count(*)::int AS n FROM pg_catalog.pg_indexes WHERE schemaname = 'public' AND indexname = ANY(${lit(EXPECTED_PARTIAL_INDEXES)})`);
  if (idx.n !== EXPECTED_PARTIAL_INDEXES.length) bad.push("partial unique indexes");
  return bad;
}

export async function runCutover(sql: SQL, options: CutoverOptions): Promise<CutoverReport> {
  validate(options);
  // 0014 needs 0005's schema and roles, so skipping 0005 skips it too.
  const o = { ...options, skip: [...new Set([...options.skip, 14])] };
  const log = o.log ?? ((line: string) => console.log(line));
  const files = await readMigrations(o.migrationsDir);
  const pending = files.filter((f) => !o.skip.includes(f.version));
  const ownerId = o.ownerId ?? randomUUID();
  let step = "preflight";
  try {
    return await sql.begin("isolation level read committed", async (tx) => {
      await tx`SET LOCAL search_path = public, pg_temp`;
      await tx`SET LOCAL lock_timeout = '15s'`;
      await tx`SET LOCAL statement_timeout = '20min'`;
      await tx`SET LOCAL idle_in_transaction_session_timeout = '30min'`;
      const version = await assertProductionConnection(tx, o);
      const [lock] = await tx`SELECT pg_try_advisory_xact_lock(${LOCK_KEY[0]}, ${LOCK_KEY[1]}) AS ok`;
      if (!lock.ok) throw new CutoverError("Another cutover or migration holds the advisory lock");
      const [rel] = await tx`SELECT to_regclass('public.users') IS NOT NULL AS users, to_regclass('public.schema_migrations') IS NOT NULL AS ledger`;
      if (rel.users || rel.ledger) throw new CutoverError("public.users or public.schema_migrations already exists: the tenant layout is already present");
      const [shape] = await tx.unsafe(`SELECT
        (SELECT count(*)::int FROM pg_catalog.pg_tables WHERE schemaname = 'public' AND tablename = ANY(${lit(COUNTED)})) AS tables,
        (SELECT count(*)::int FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
           WHERE a.attname = 'user_id' AND NOT a.attisdropped AND c.relname = ANY(${lit(COUNTED)})) AS already`);
      if (shape.tables !== COUNTED.length) throw new CutoverError("The database does not have every legacy table");
      if (shape.already !== 0) throw new CutoverError("A legacy table already has user_id: this is not the single-owner layout");
      const [running] = await tx`SELECT count(*)::int AS n FROM public.pipeline_runs WHERE status = 'running'`;
      if (running.n !== 0) throw new CutoverError(`${running.n} pipeline run(s) are still running; wait for them or stop the service`);
      const drift = await tx`SELECT c.relname AS name, pg_catalog.pg_get_indexdef(i.indexrelid) AS def
        FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
        JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
        WHERE i.indrelid = 'public.notes'::regclass AND i.indisunique AND i.indnkeyatts = 1 AND a.attname = 'source_key'`;
      const known = "CREATE UNIQUE INDEX notes_source_key_idx ON public.notes USING btree (source_key) WHERE (source_key IS NOT NULL)";
      if (drift.some((d) => d.name !== "notes_source_key_idx" || d.def !== known)) throw new CutoverError("An unrecognised unique index exists on notes(source_key); review it before cutover");
      if (drift.length && !o.dropNotesSourceKeyIndex) {
        throw new CutoverError("The hand-applied unique index notes_source_key_idx blocks migration 0004. Review it and pass --drop-notes-source-key-index to drop it inside the cutover (0004 replaces it with notes_owner_source_key_uq)");
      }
      if (pending.some((f) => f.name.startsWith("0006"))) {
        const [ext] = await tx`SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'btree_gin')
          OR EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'btree_gin') AS ok`;
        if (!ext.ok) throw new CutoverError("Migration 0006 needs the btree_gin extension to be installed on the server");
      }
      const lacking = await rolesLackingParameterGrant(tx, o.bridgeRoles);
      if (lacking.length) {
        throw new CutoverError(`A superuser must first run once (the bridge persists app.user_id on roles): ${lacking.map(grantStatement).join(" ")}`);
      }
      const [others] = await tx`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`;
      const [size] = await tx`SELECT pg_size_pretty(pg_database_size(current_database())) AS size`;
      const before: Record<string, number> = {};
      for (const t of COUNTED) before[t] = await count(tx, t);

      log(`Target ${o.expectDb} (PostgreSQL ${Math.floor(version / 10000)}), ${size.size}, ${others.n} other session(s) connected`);
      log(`Mode: ${o.dryRun ? "DRY RUN (rolled back)" : "APPLY (commits)"}; owner ${maskEmail(o.ownerEmail)}; bridge roles ${o.bridgeRoles.join(",")}`);
      log(`Plan: create owner, apply ${pending.map((f) => f.name.slice(0, 4)).join(" ")}, skip ${o.skip.map((v) => String(v).padStart(4, "0")).join(" ") || "none"}, owner bridge`);
      log("Row counts before:");
      for (const t of COUNTED) log(`  ${t.padEnd(32)} ${before[t]}`);

      step = "ledger";
      await tx`CREATE TABLE public.schema_migrations (
        version integer PRIMARY KEY CHECK (version > 0),
        name text NOT NULL UNIQUE,
        sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
        applied_at timestamptz NOT NULL DEFAULT current_timestamp)`;
      await tx`CREATE TABLE public.schema_migration_skips (
        version integer PRIMARY KEY CHECK (version > 0),
        name text NOT NULL UNIQUE,
        sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
        reason text NOT NULL,
        skipped_at timestamptz NOT NULL DEFAULT current_timestamp)`;
      for (const f of files.filter((m) => o.skip.includes(m.version))) {
        await tx`INSERT INTO public.schema_migration_skips (version, name, sha256, reason)
          VALUES (${f.version}, ${f.name}, ${f.sha256}, 'not applied by the production cutover: needs roles the cutover cannot create')`;
      }

      const applied: string[] = [];
      for (const f of pending) {
        step = `migration ${f.name}`;
        if (f.version === 4) {
          step = "constraint names";
          try {
            const n = await normalizeProductionConstraints(tx, log);
            if (n.renamed + n.droppedDuplicates) log(`  normalized constraint names: ${n.renamed} renamed, ${n.droppedDuplicates} duplicate(s) dropped`);
          } catch (e) { throw e instanceof NormalizeError ? new CutoverError(e.message) : e; }
          step = `migration ${f.name}`;
        }
        if (f.version === 4 && drift.length) {
          await tx`DROP INDEX public.notes_source_key_idx`;
          log("  dropped hand-applied index notes_source_key_idx (replaced by notes_owner_source_key_uq)");
        }
        await tx.unsafe(guardedSql(f));
        await tx`INSERT INTO public.schema_migrations (version, name, sha256) VALUES (${f.version}, ${f.name}, ${f.sha256})`;
        applied.push(f.name);
        if (f.version === 1) {
          // 0001 creates users; 0002 and later read the owner and the gates from transaction-local settings.
          step = "owner";
          await tx`INSERT INTO public.users (id, email, email_verified_at, role, status)
            VALUES (${ownerId}::uuid, ${o.ownerEmail}, now(), 'admin', 'active')`;
          await tx`SELECT set_config('pidra.migration_owner_id', ${ownerId}, true), set_config('pidra.migration_owner_email', ${o.ownerEmail}, true),
            set_config('pidra.migration_enforce', 'on', true)`;
        }
        if (f.version === 2) {
          // Forced RLS arrives with 0003, after which a NULL or foreign owner is no longer visible to this role.
          step = "backfill check";
          for (const t of LEGACY_TENANT_TABLES) {
            const [r] = await tx.unsafe(`SELECT count(*) FILTER (WHERE user_id IS NULL)::int AS nulls,
              count(*) FILTER (WHERE user_id <> '${ownerId}'::uuid)::int AS foreign_rows FROM public."${t}"`);
            if (r.nulls !== 0 || r.foreign_rows !== 0) throw new CutoverError(`Backfill left unassigned or foreign rows in ${t}`);
          }
        }
        log(`  applied ${f.name}`);
      }

      step = "owner bridge";
      await applyOwnerBridge(tx, ownerId, o.bridgeRoles);
      log(`  applied owner bridge on ${LEGACY_TENANT_TABLES.length} tables and roles ${o.bridgeRoles.join(",")}`);

      step = "post-checks";
      const problems: string[] = [];
      const [meta] = await tx.unsafe(`SELECT
        (SELECT count(*)::int FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
          WHERE c.relname = ANY(${lit([...LEGACY_TENANT_TABLES, ...SCOPED_TENANT_TABLES, "users"])})
            AND c.relrowsecurity AND c.relforcerowsecurity) AS forced,
        (SELECT count(*)::int FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
          WHERE a.attname = 'user_id' AND a.attnotnull AND c.relname = ANY(${lit(LEGACY_TENANT_TABLES)})) AS notnull,
        (SELECT count(*)::int FROM pg_catalog.pg_constraint WHERE NOT convalidated AND connamespace = 'public'::regnamespace) AS unvalidated`);
      if (meta.forced !== LEGACY_TENANT_TABLES.length + SCOPED_TENANT_TABLES.length + 1) problems.push("forced row security is not on every tenant table");
      if (meta.notnull !== LEGACY_TENANT_TABLES.length) problems.push("user_id is nullable on a legacy table");
      if (meta.unvalidated !== 0) problems.push("an unvalidated constraint remains");
      problems.push(...(await expectedKeysPresent(tx)).map((k) => `unique key missing: ${k}`));
      const ledger = await tx`SELECT name FROM public.schema_migrations ORDER BY version`;
      if (ledger.map((r) => r.name).join() !== applied.join()) problems.push("migration ledger differs from the applied list");
      problems.push(...(await verifyOwnerBridge(tx, ownerId, o.bridgeRoles)).map((p) => `owner bridge: ${p}`));

      // Unscoped, forced RLS must hide every row from the owning role; scoped to the owner it must show exactly
      // the pre-cutover rows. Together these prove RLS is live and nothing was dropped, hidden or reassigned.
      await tx`SELECT set_config('app.user_id', '', true)`;
      for (const t of LEGACY_TENANT_TABLES) if (before[t] > 0 && (await count(tx, t)) !== 0) problems.push(`rows of ${t} are visible without a scope`);
      await tx`SELECT set_config('app.user_id', ${ownerId}, true)`;
      const after: Record<string, number> = {};
      for (const t of COUNTED) {
        after[t] = await count(tx, t);
        if (after[t] !== before[t]) problems.push(`row count of ${t} changed (${before[t]} -> ${after[t]})`);
      }
      const [owners] = await tx`SELECT count(*)::int AS n FROM public.users WHERE id = ${ownerId}::uuid AND role = 'admin' AND status = 'active' AND email_verified_at IS NOT NULL`;
      if (owners.n !== 1) problems.push("the owner row is not readable under its own scope");
      for (const t of SCOPED_TENANT_TABLES) if ((await count(tx, t)) !== 0) problems.push(`new table ${t} is not empty`);
      if (problems.length) throw new CutoverError(`Post-check failed, nothing was committed: ${problems.join("; ")}`);
      log("Post-checks passed: counts equal, owner-only rows, forced RLS live, unique keys present, bridge complete");
      log("Row counts after (scoped to the owner):");
      for (const t of COUNTED) log(`  ${t.padEnd(32)} ${after[t]}`);

      const report: CutoverReport = { committed: !o.dryRun, ownerId, applied, skipped: files.filter((f) => o.skip.includes(f.version)).map((f) => f.name), before, after };
      if (o.dryRun) throw new DryRun(report);
      return report;
    });
  } catch (e) {
    if (e instanceof DryRun) { log("Dry run complete: rolled back, the database is unchanged"); return e.report; }
    if (e instanceof CutoverError) throw e;
    const state = (e as { errno?: string }).errno;
    throw new CutoverError(`Step "${step}" failed${state && /^[0-9A-Z]{5}$/.test(state) ? ` (SQLSTATE ${state})` : ""}; the transaction was rolled back and the database is unchanged`);
  }
}

/** Value-taking flags accept `--flag value` and `--flag=value`. Unknown flags are refused. */
export function parseCutoverArgs(argv: readonly string[], env: Record<string, string | undefined>): { url: string; options: CutoverOptions } {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const valued = new Set(["--expect-db", "--expect-user", "--expect-session-user", "--owner-email", "--bridge-roles", "--skip"]);
  for (let i = 0; i < argv.length; i++) {
    const [name, inline] = argv[i].split(/=(.*)/s, 2);
    if (name === "--dry-run" || name === "--apply" || name === "--drop-notes-source-key-index") { flags.add(name); continue; }
    if (!valued.has(name) || values.has(name)) throw new CutoverError(`Unknown or repeated argument ${name}`);
    const value = inline ?? argv[++i];
    if (!value || value.startsWith("--")) throw new CutoverError(`${name} needs a value`);
    values.set(name, value);
  }
  if (flags.has("--dry-run") === flags.has("--apply")) throw new CutoverError("Pass exactly one of --dry-run and --apply");
  const url = env.CUTOVER_DATABASE_URL;
  if (!url) throw new CutoverError("CUTOVER_DATABASE_URL is not set (the target is never read from .env)");
  const need = (n: string) => values.get(n) ?? (() => { throw new CutoverError(`${n} is required`); })();
  const expectDb = need("--expect-db");
  const expectUser = values.get("--expect-user") ?? "pidra";
  return {
    url,
    options: {
      expectDb, expectUser, expectSessionUser: values.get("--expect-session-user") ?? expectUser,
      ownerEmail: need("--owner-email"), bridgeRoles: need("--bridge-roles").split(",").map((r) => r.trim()),
      skip: (values.get("--skip") ?? "").split(",").filter(Boolean).map(Number), dryRun: flags.has("--dry-run"),
      dropNotesSourceKeyIndex: flags.has("--drop-notes-source-key-index"),
    },
  };
}

if (import.meta.main) {
  let db: SQL | undefined;
  try {
    const { url, options } = parseCutoverArgs(Bun.argv.slice(2), process.env);
    db = new SQL(url, { max: 1, connectionTimeout: 15 });
    const started = performance.now();
    const report = await runCutover(db, options);
    const took = `${((performance.now() - started) / 1000).toFixed(1)}s`;
    console.log(report.committed ? `COMMITTED in ${took}; owner id ${report.ownerId}` : `ROLLED BACK (dry run) in ${took}`);
  } catch (err) {
    console.error(err instanceof CutoverError ? err.message : "Cutover failed before connecting");
    process.exitCode = 1;
  } finally { await db?.close(); }
}
