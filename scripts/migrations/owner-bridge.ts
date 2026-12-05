// Owner bridge: a temporary, owner-only shim so the legacy single-owner code keeps working on the
// tenant layout. Legacy columns default user_id to app.user_id and the login roles pin that GUC.
import type { SQL } from "bun";
import { LEGACY_TENANT_TABLES } from "../../src/db/tenant-catalog";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLE = /^[a-z][a-z0-9_]{0,62}$/;
/** The GUC every tenant policy and the bridge default read; tenant-aware code overrides it per transaction. */
export const BRIDGE_GUC = "app.user_id";
const DEFAULT_EXPR = "nullif(current_setting('app.user_id', true), '')::uuid";

/** Validation failures and refusals carry fixed text only: never a row, query or connection detail. */
export class BridgeError extends Error {}

function validate(roles: readonly string[], ownerId?: string): void {
  if (ownerId !== undefined && !UUID.test(ownerId)) throw new BridgeError("Owner id must be a UUID");
  if (!Array.isArray(roles) || roles.length === 0 || new Set(roles).size !== roles.length || !roles.every((r) => ROLE.test(r))) {
    throw new BridgeError("Bridge roles must be a non-empty list of distinct lowercase role names");
  }
}

const quote = (name: string) => `"${name}"`;

/** Runs `fn` atomically on a pool (BEGIN) or inside the caller's transaction (SAVEPOINT). */
async function atomically<T>(sql: SQL, fn: (tx: SQL) => Promise<T>): Promise<T> {
  const nested = sql as unknown as { savepoint?: (f: (tx: SQL) => Promise<T>) => Promise<T> };
  return typeof nested.savepoint === "function" ? nested.savepoint(fn) : sql.begin(fn);
}

/** Runs `fn` with app.user_id set to `id` for this transaction, restoring the previous value after.
 * Forced RLS on users hides the owner row from a connection that carries no scope. */
async function scoped<T>(tx: SQL, id: string, fn: () => Promise<T>): Promise<T> {
  const [{ prev }] = await tx`SELECT current_setting('app.user_id', true) AS prev`;
  await tx`SELECT set_config('app.user_id', ${id}, true)`;
  try { return await fn(); } finally { await tx`SELECT set_config('app.user_id', ${prev ?? ""}, true)`; }
}

/** ALTER ROLE ... SET is allowed on oneself, so a login that acts as another role (role-level `role=`)
 * steps back to its session identity for the statement instead of needing CREATEROLE. */
async function alterRoleSetting(tx: SQL, role: string, value: string | null): Promise<void> {
  const [{ cu, su }] = await tx`SELECT current_user AS cu, session_user AS su`;
  const stmt = value === null ? `ALTER ROLE ${quote(role)} RESET ${BRIDGE_GUC}` : `ALTER ROLE ${quote(role)} SET ${BRIDGE_GUC} = '${value}'`;
  if (role !== cu && role === su) {
    await tx`SET LOCAL ROLE NONE`;
    try { await tx.unsafe(stmt); } finally { await tx.unsafe(`SET LOCAL ROLE ${quote(cu)}`); }
  } else {
    await tx.unsafe(stmt);
  }
}

async function bridgeableDefaults(tx: SQL): Promise<Map<string, string | null>> {
  const rows = await tx`
    SELECT c.relname AS table_name, pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS expr, a.atttypid = 'uuid'::regtype AS is_uuid
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid AND c.relkind = 'r'
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attname = 'user_id' AND NOT a.attisdropped`;
  const out = new Map<string, string | null>();
  for (const r of rows) if (r.is_uuid) out.set(r.table_name, r.expr);
  return out;
}

const isBridgeDefault = (expr: string | null) => expr !== null && expr.includes("'app.user_id'");

async function roleSettings(tx: SQL): Promise<Map<string, string>> {
  const rows = await tx`
    SELECT r.rolname, s.setconfig FROM pg_catalog.pg_db_role_setting s
    JOIN pg_catalog.pg_roles r ON r.oid = s.setrole WHERE s.setdatabase = 0`;
  const out = new Map<string, string>();
  for (const r of rows) for (const kv of r.setconfig as string[]) if (kv.startsWith(`${BRIDGE_GUC}=`)) out.set(r.rolname, kv.slice(BRIDGE_GUC.length + 1));
  return out;
}

/** PostgreSQL 15+ lets a non-superuser persist a custom setting such as app.user_id on a role only after a
 * superuser ran `GRANT SET ON PARAMETER app.user_id TO <role>` once. Returns the roles still lacking it. */
export async function rolesLackingParameterGrant(tx: SQL, roles: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const r of roles) {
    if (!ROLE.test(r)) throw new BridgeError("Invalid role name");
    const [row] = await tx`SELECT pg_catalog.has_parameter_privilege(${r}, ${BRIDGE_GUC}, 'SET') AS ok`;
    if (!row.ok) out.push(r);
  }
  return out;
}

export const grantStatement = (role: string) => `GRANT SET ON PARAMETER ${BRIDGE_GUC} TO ${role};`;

/** Idempotent and atomic. Refuses a different existing default or a role already bridged to another
 * owner: call removeOwnerBridge first. Roles must exist and must not bypass RLS. */
export async function applyOwnerBridge(sql: SQL, ownerId: string, roles: readonly string[]): Promise<void> {
  validate(roles, ownerId);
  await atomically(sql, async (tx) => {
    const defaults = await bridgeableDefaults(tx);
    for (const t of LEGACY_TENANT_TABLES) {
      if (!defaults.has(t)) throw new BridgeError("Tenant layout is missing user_id on a legacy table");
      const expr = defaults.get(t) ?? null;
      if (expr !== null && !isBridgeDefault(expr)) throw new BridgeError("A legacy user_id column already has a foreign default");
    }
    const found = await scoped(tx, ownerId, async () => (await tx`SELECT count(*)::int AS n FROM public.users WHERE id = ${ownerId}::uuid AND status = 'active'`)[0].n);
    if (found !== 1) throw new BridgeError("Owner is not an active user visible to this connection");
    const known = await tx`SELECT rolname, rolsuper, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname IN ${tx(roles)}`;
    if (known.length !== roles.length) throw new BridgeError("A bridge role does not exist");
    if (known.some((r) => r.rolsuper || r.rolbypassrls)) throw new BridgeError("A bridge role bypasses row security; the bridge would scope nothing");
    const lacking = await rolesLackingParameterGrant(tx, roles);
    if (lacking.length) throw new BridgeError(`A superuser must first run once: ${lacking.map(grantStatement).join(" ")}`);
    const existing = await roleSettings(tx);
    for (const r of roles) {
      const current = existing.get(r);
      if (current !== undefined && current.toLowerCase() !== ownerId.toLowerCase()) throw new BridgeError("A bridge role is already bridged to a different owner");
    }
    for (const t of LEGACY_TENANT_TABLES) await tx.unsafe(`ALTER TABLE public.${quote(t)} ALTER COLUMN user_id SET DEFAULT ${DEFAULT_EXPR}`);
    for (const r of roles) await alterRoleSetting(tx, r, ownerId.toLowerCase());
  });
}

/** Idempotent and atomic. Drops only bridge defaults; takes effect for roles on their next connection. */
export async function removeOwnerBridge(sql: SQL, roles: readonly string[]): Promise<void> {
  validate(roles);
  await atomically(sql, async (tx) => {
    const defaults = await bridgeableDefaults(tx);
    for (const t of LEGACY_TENANT_TABLES) {
      if (isBridgeDefault(defaults.get(t) ?? null)) await tx.unsafe(`ALTER TABLE public.${quote(t)} ALTER COLUMN user_id DROP DEFAULT`);
    }
    const known = await tx`SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ${tx(roles)}`;
    const lacking = await rolesLackingParameterGrant(tx, known.map((r) => r.rolname));
    if (lacking.length) throw new BridgeError(`A superuser must first run once: ${lacking.map(grantStatement).join(" ")}`);
    for (const r of known) await alterRoleSetting(tx, r.rolname, null);
  });
}

/** What is left of the bridge: legacy tables whose user_id still defaults from the GUC, and the given roles that are
 * still pinned (role -> owner id). Both empty means the bridge is gone. */
export async function bridgeState(sql: SQL, roles: readonly string[]): Promise<{ tables: string[]; pinned: Record<string, string> }> {
  validate(roles);
  const defaults = await bridgeableDefaults(sql);
  const settings = await roleSettings(sql);
  return {
    tables: LEGACY_TENANT_TABLES.filter((t) => isBridgeDefault(defaults.get(t) ?? null)),
    pinned: Object.fromEntries(roles.filter((r) => settings.has(r)).map((r) => [r, settings.get(r)!])),
  };
}

/** Problems found, empty when the bridge is complete: every legacy default present and every role pinned to the owner. */
export async function verifyOwnerBridge(sql: SQL, ownerId: string, roles: readonly string[]): Promise<string[]> {
  validate(roles, ownerId);
  const problems: string[] = [];
  const defaults = await bridgeableDefaults(sql);
  const missing = LEGACY_TENANT_TABLES.filter((t) => !isBridgeDefault(defaults.get(t) ?? null));
  if (missing.length) problems.push(`user_id default missing on: ${missing.join(", ")}`);
  const settings = await roleSettings(sql);
  for (const r of roles) {
    const v = settings.get(r);
    if (v === undefined) problems.push(`role ${r} has no ${BRIDGE_GUC} setting`);
    else if (v.toLowerCase() !== ownerId.toLowerCase()) problems.push(`role ${r} is pinned to a different owner`);
  }
  return problems;
}
