// Local Phase 1 migration engine. It takes an explicit disposable database and immutable, ordered
// SQL files, never DATABASE_URL. A database-level lock serializes validation, DDL, and its journal.
import type { SQL } from "bun";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { SessionRoles } from "./session-roles";

const FILE = /^(\d{4})_[a-z][a-z0-9]*(?:_[a-z0-9]+)*\.sql$/;
const ROOT = join(import.meta.dir, "../../migrations");
const checksum = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
export type Migration = Readonly<{ version: number; name: string; sha256: string; sql: string }>;
export interface Options {
  /** No implicit backfill or enforcement. Only the additive first migration is selected by default. */
  through?: number;
  owner?: Readonly<{ id: string; email: string }>;
  enforce?: boolean;
  sessionRoles?: SessionRoles;
}

/** Missing, renamed, and out-of-order migrations must not silently succeed on the next rehearsal. */
export async function readMigrations(dir = ROOT): Promise<Migration[]> {
  const entries = (await readdir(dir, { withFileTypes: true }))
    .filter((e) => e.name.toLowerCase().endsWith(".sql")).sort((a, b) => a.name < b.name ? -1 : 1);
  if (!entries.length) throw new Error("No numbered SQL migrations found");
  return Promise.all(entries.map(async (entry, i) => {
    const { name } = entry;
    if (!entry.isFile() || !FILE.test(name) || Number(name.slice(0, 4)) !== i + 1) {
      throw new Error("Expected an uninterrupted sequence of regular NNNN_snake_case.sql files, starting at 0001");
    }
    const raw = await readFile(join(dir, name));
    const sql = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
    if (!sql.trim() || sql.includes("\0") || sql.startsWith("\uFEFF")) throw new Error(`Invalid text in ${name}`);
    return { version: i + 1, name, sha256: checksum(raw), sql };
  }));
}

type Tx = SQL;

/** Require a loopback connection, the harness login, and an exact random-clone name as seen by PG
 * itself. No --force switch; a real migration entry point is not part of this local rehearsal. */
export async function assertFixtureConnection(tx: Tx): Promise<void> {
  const [r] = await tx`
    SELECT current_database() ~ '^t_[a-f0-9]{16}$' AND session_user = 'test'
       AND inet_server_addr() IN ('127.0.0.1'::inet, '::1'::inet) AS ok`;
  if (r?.ok !== true) throw new Error("Refusing migrations outside an isolated local test database");
}

/** Server-enforced transaction boundary: SPI runs the trusted SQL text as an indivisible script,
 * so even a stray top-level COMMIT/ROLLBACK in a migration fails without committing partial DDL.
 * The delimiters never occur in the body, which can contain DO blocks, functions and comments. */
export function guardedSql(m: Migration) {
  let quote = "pidra_migration";
  while (m.sql.includes(`$${quote}$`) || m.sql.includes(`$${quote}_do$`)) quote += "_";
  return `DO $${quote}_do$ BEGIN EXECUTE $${quote}$${m.sql}$${quote}$; END $${quote}_do$`;
}

/** Apply a prefix as one transaction, or roll back the entire pending batch. Validates checksums
 * even on a no-op run and rejects manual ledger edits/gaps, filename drift, and downgrade attempts. */
export async function runMigrations(db: SQL, files: readonly Migration[], opts: Options = {}): Promise<string[]> {
  const through = opts.through ?? 1;
  if (!Number.isSafeInteger(through) || through < 1 || through > files.length) throw new Error("Unknown migration target");
  for (const [i, f] of files.entries()) {
    if (f.version !== i + 1 || !FILE.test(f.name) || Number(f.name.slice(0, 4)) !== f.version || checksum(f.sql) !== f.sha256) {
      throw new Error("Invalid migration manifest");
    }
  }
  if (through >= 2 && (!opts.owner || !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(opts.owner.id)
    || !opts.owner.email || opts.owner.email.includes("\0"))) throw new Error("Backfill requires an explicit verified owner");
  if (through >= 3 && opts.enforce !== true) throw new Error("Enforcement must be explicitly enabled");
  const roleName = /^[a-z][a-z0-9_]{0,62}$/;
  if (through >= 5 && (!opts.sessionRoles || opts.sessionRoles.definer === opts.sessionRoles.execute
    || !roleName.test(opts.sessionRoles.definer) || !roleName.test(opts.sessionRoles.execute))) {
    throw new Error("Session lookup requires two explicit synthetic capabilities");
  }
  // READ COMMITTED refreshes the ledger snapshot after a concurrent holder releases the lock.
  return db.begin("isolation level read committed", async (tx) => {
    await assertFixtureConnection(tx);
    await tx`SET LOCAL search_path = public, pg_temp`;
    await tx`SET LOCAL lock_timeout = '10s'`;
    await tx`SET LOCAL statement_timeout = '60s'`;
    await tx`SELECT pg_advisory_xact_lock(73482910, 12470)`;
    await tx`CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version integer PRIMARY KEY CHECK (version > 0),
      name text NOT NULL UNIQUE,
      sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
      applied_at timestamptz NOT NULL DEFAULT current_timestamp
    )`;
    const rows = await tx`SELECT version, name, sha256 FROM public.schema_migrations ORDER BY version`;
    for (const [i, row] of rows.entries()) {
      const file = files[i];
      if (!file || row.version !== file.version || row.name !== file.name || row.sha256 !== file.sha256) {
        throw new Error("Applied migration history differs from the checked-in manifest; refusing further writes");
      }
    }
    if (through < rows.length) throw new Error("Requested target precedes already applied migrations");
    if (opts.owner) {
      await tx`SELECT set_config('pidra.migration_owner_id', ${opts.owner.id}, true),
                      set_config('pidra.migration_owner_email', ${opts.owner.email}, true)`;
    }
    if (opts.enforce === true) await tx`SELECT set_config('pidra.migration_enforce', 'on', true)`;
    if (opts.sessionRoles) {
      await tx`SELECT set_config('pidra.migration_session_definer', ${opts.sessionRoles.definer}, true),
                      set_config('pidra.migration_session_execute', ${opts.sessionRoles.execute}, true)`;
    }
    const applied: string[] = [];
    for (const file of files.slice(rows.length, through)) {
      try {
        await tx.unsafe(guardedSql(file));
        await tx`INSERT INTO public.schema_migrations (version, name, sha256)
                  VALUES (${file.version}, ${file.name}, ${file.sha256})`;
      } catch (e) {
        const state = (e as { errno?: string }).errno;
        // Never echo query text, database details, parameters or row values in operator output.
        throw new Error(`Migration ${file.name} failed${state && /^[0-9A-Z]{5}$/.test(state) ? " (SQLSTATE " + state + ")" : ""}; batch rolled back`);
      }
      applied.push(file.name);
    }
    if (through >= 5 && opts.sessionRoles) {
      // A repeated run must not claim that a different set of capability principals was applied.
      const [verified] = await tx`SELECT
        p.proowner = pg_catalog.to_regrole(${opts.sessionRoles.definer})::oid
        AND EXISTS (SELECT FROM pg_catalog.aclexplode(p.proacl) a
          WHERE a.grantee = pg_catalog.to_regrole(${opts.sessionRoles.execute})::oid AND a.privilege_type = 'EXECUTE')
        AND NOT EXISTS (SELECT FROM pg_catalog.aclexplode(p.proacl) a
          WHERE a.grantee NOT IN (p.proowner, pg_catalog.to_regrole(${opts.sessionRoles.execute})::oid)) AS ok
        FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure('pidra_auth.resolve_session(text)')`;
      if (!verified?.ok) throw new Error("Session resolver role grants differ from the explicit reviewed capabilities");
    }
    return applied;
  });
}
