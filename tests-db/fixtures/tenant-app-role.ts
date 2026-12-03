// Creates a least-privilege synthetic app login for real driver tests. Input is a harness database,
// not a service DSN: credentials, remote hosts, alternative databases, role names and raw SQL are rejected.
import type { SQL } from "bun";
import { assertFixtureConnection } from "../../scripts/migrations/runner";
import { LEGACY_TENANT_TABLES, SCOPED_TENANT_TABLES } from "../../src/db/tenant-catalog";

type Op = "SELECT" | "INSERT" | "UPDATE" | "DELETE";
type Table = (typeof LEGACY_TENANT_TABLES)[number] | (typeof SCOPED_TENANT_TABLES)[number];
export type TenantAppGrants = Partial<Record<Table, readonly Op[]>> & { users?: readonly "SELECT"[] };
const tables = new Set<string>([...LEGACY_TENANT_TABLES, ...SCOPED_TENANT_TABLES]);
const ops = new Set<string>(["SELECT", "INSERT", "UPDATE", "DELETE"]);

/** Only the local temporary PostgreSQL cluster uses passwordless TCP logins. Its own teardown
 * disposes of the generated role. This helper does not change DATABASE_URL or grant any membership. */
export async function createTenantAppRole(
  fixture: { sql: SQL; url: string }, grants: TenantAppGrants,
): Promise<{ role: string; url: string }> {
  const u = new URL(fixture.url);
  if (!["postgres:", "postgresql:"].includes(u.protocol) || u.hostname !== "127.0.0.1" || !u.port
      || !/^\/t_[a-f0-9]{16}$/.test(u.pathname) || u.username !== "test" || u.password || u.search || u.hash) {
    throw new Error("Not a local throwaway database URL");
  }
  const entries = Object.entries(grants).map(([table, operations]) =>
    [table, Array.isArray(operations) ? [...operations] : []] as const);
  for (const [table, operations] of entries) {
    if ((!tables.has(table) && table !== "users") || !Array.isArray(operations) || !operations.length
      || operations.some((op) => !ops.has(op) || table === "users" && op !== "SELECT")) {
      throw new Error("Invalid tenant fixture table or privilege");
    }
  }
  const role = "tenant_fixture_" + crypto.randomUUID().replaceAll("-", "");
  await fixture.sql.begin(async (tx) => {
    await assertFixtureConnection(tx);
    const [bound] = await tx`SELECT current_database() = ${u.pathname.slice(1)} AND inet_server_port() = ${Number(u.port)}::int AS ok`;
    if (!bound?.ok) throw new Error("Harness database URL mismatch");
    await tx.unsafe(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`);
    await tx.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
    for (const [table, operations] of entries) {
      await tx.unsafe(`GRANT ${[...new Set(operations)].join(", ")} ON TABLE public."${table}" TO ${role}`);
    }
  });
  u.username = role;
  return { role, url: u.href };
}
