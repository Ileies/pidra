// Throwaway-cluster helpers that mimic production roles: a non-superuser `pidra` owning the objects and
// a login `ileies` acting as pidra via a role-level `role=`. Used by the prod-copy rehearsal, the owner-bridge test layout and tests.
import { SQL } from "bun";

export const PROD_OWNER_ROLE = "pidra";
export const PROD_LOGIN_ROLE = "ileies";
export interface ProdRoles { owner: string; login: string }
export const PROD_ROLES: ProdRoles = { owner: PROD_OWNER_ROLE, login: PROD_LOGIN_ROLE };

const IDENT = /^[a-z][a-z0-9_]{0,62}$/;
const ident = (n: string) => { if (!IDENT.test(n)) throw new Error("Unsafe identifier"); return n; };

/** Cluster-level roles. `createdb` is only for the test layout, where the owner role clones template databases. */
export async function createProdLikeRoles(admin: SQL, opts: { createdb?: boolean; roles?: ProdRoles } = {}): Promise<void> {
  const { owner, login } = opts.roles ?? PROD_ROLES;
  await admin.unsafe(`CREATE ROLE ${ident(owner)} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE ${opts.createdb ? "CREATEDB" : "NOCREATEDB"}`);
  await admin.unsafe(`CREATE ROLE ${ident(login)} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB INHERIT`);
  await admin.unsafe(`GRANT ${owner} TO ${login}`);
  await admin.unsafe(`ALTER ROLE ${login} SET role = '${owner}'`);
}

/** Random role names for tests that share one cluster with other files. */
export function uniqueProdRoles(): ProdRoles {
  const part = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  return { owner: `pidra_${part}`, login: `ileies_${part}` };
}

/** The one-time superuser step the real cutover documents: lets the non-superuser roles persist app.user_id. */
export async function grantBridgeParameter(admin: SQL, roles: readonly string[] = [PROD_OWNER_ROLE, PROD_LOGIN_ROLE]): Promise<void> {
  for (const r of roles) await admin.unsafe(`GRANT SET ON PARAMETER app.user_id TO ${ident(r)}`);
}

/** An empty database owned by the production-like owner role. `name` is a harness-generated identifier. */
export async function createOwnedDatabase(admin: SQL, name: string, template = "template0", owner = PROD_OWNER_ROLE): Promise<void> {
  await admin.unsafe(`CREATE DATABASE ${ident(name)} OWNER ${ident(owner)} TEMPLATE ${ident(template)}`);
}

/** Runs `ddl` with the owner role as current_user, so every created object belongs to it like in production. */
export async function loadAsOwner(superuserDb: SQL, ddl: string, owner = PROD_OWNER_ROLE): Promise<void> {
  await superuserDb.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL ROLE ${ident(owner)}`);
    await tx.unsafe(ddl);
  });
}

/** Login URL for one of the production-like roles on a harness database URL. */
export function urlAs(baseUrl: string, role: string, database?: string): string {
  const u = new URL(baseUrl);
  u.username = role;
  if (database) u.pathname = `/${database}`;
  return u.href;
}
