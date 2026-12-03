// Points `src/db` at a login that is subject to RLS, which `withPipelineUser` requires. Call after `useTestDatabase()`
// and before importing any module that reaches `src/db`; `database.sql` stays the harness login for seeding.
import { SQL } from "bun";
import { assertThrowawayUrl, testLayout } from "../../scripts/lib/test-postgres";
import { LEGACY_TENANT_TABLES, SCOPED_TENANT_TABLES } from "../../src/db/tenant-catalog";
import { createTenantAppRole, type TenantAppGrants } from "./tenant-app-role";
import type { TestDatabase } from "./database";

/**
 * A harness login that bypasses RLS, for seeding a second account's rows and the `users` row itself.
 * Tenant layout: `database.sql` already is the superuser. Owner-bridge layout: `database.sql` is the pinned
 * table owner, so each statement runs on a short-lived superuser connection to the same clone (nothing stays
 * open to block the clone's teardown). Rows it inserts must name `user_id`.
 */
export type SuperuserSql = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<any[]>;
export function superuserSql(fixture: TestDatabase): SuperuserSql {
  if (testLayout() !== "owner-bridge") return fixture.sql as unknown as SuperuserSql;
  const url = new URL(process.env.PIDRA_TEST_SUPERUSER_URL ?? "");
  url.pathname = `/${fixture.name}`;
  assertThrowawayUrl(url.href);
  return async (strings, ...values) => {
    const sql = new SQL(url.href, { max: 1 });
    try {
      return [...(await sql(strings, ...values))];
    } finally {
      await sql.close();
    }
  };
}

/** Every account table with full DML, for tests that drive a wide surface (a route, a whole phase). */
export const ALL_TABLE_GRANTS: TenantAppGrants = Object.fromEntries(
  [...LEGACY_TENANT_TABLES, ...SCOPED_TENANT_TABLES].map((table) => [table, ["SELECT", "INSERT", "UPDATE", "DELETE"] as const]),
);

/** Tenant layout: a least-privilege non-superuser login with `grants`. Owner-bridge layout: the table owner is already such a login. */
export async function useAppConnection(fixture: TestDatabase, grants: TenantAppGrants): Promise<void> {
  if (testLayout() === "owner-bridge") return;
  process.env.DATABASE_URL = (await createTenantAppRole(fixture, grants)).url;
}
