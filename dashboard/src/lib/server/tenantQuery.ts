// One authenticated user's database operation on one reserved connection. This module has no
// request/cookie parsing, fallback owner, or process-wide "current user".
import type postgres from "postgres";
import { requireTenantId, type TenantId } from "../../../../src/db/tenant-id";

// Only bind data: no generic async callbacks, driver fragments, raw SQL helpers or database
// connection escape this boundary. Compose reads/writes that must be atomic in one SQL statement.
type Value = postgres.Serializable | readonly Value[];
type Query = <Row extends object = Record<string, unknown>>(
  template: TemplateStringsArray,
  ...values: Value[]
) => Promise<Row[]>;

/**
 * `user` must come from the verified server-side session row, never a request parameter. Use an
 * explicit user_id predicate in the statement too; the transaction context enables RLS as a backstop.
 * Resolve network/AI inputs before calling. The caller receives plain rows only, after commit.
 */
export function createUserQuery(getPool: () => postgres.Sql, isolation: "serializable" | "read committed" = "read committed") {
  return function userQuery(user: TenantId): Query {
    const id = requireTenantId(user);
    return async function query<Row extends object>(template: TemplateStringsArray, ...values: Value[]): Promise<Row[]> {
      if (!Array.isArray(template) || !Array.isArray(template.raw)) throw new TypeError("Use a tagged SQL template");
      const result = await getPool().begin("isolation level " + isolation, async (tx) => {
        const [scope] = await tx<{ user_id: string }[]>`
          SELECT pg_catalog.set_config('app.user_id', ${id}, true) AS user_id,
                 pg_catalog.set_config('statement_timeout', '10000', true),
                 pg_catalog.set_config('lock_timeout', '2000', true),
                 pg_catalog.set_config('idle_in_transaction_session_timeout', '5000', true)
          FROM pg_catalog.pg_roles
          WHERE rolname = current_user AND NOT rolsuper AND NOT rolbypassrls`;
        if (scope?.user_id !== id) throw new Error("Dashboard requires a non-superuser role without BYPASSRLS");
        // Wrapping avoids postgres.js treating a returned array as a batch of promises.
        return { rows: [...await tx<Row[]>(template, ...values)] };
      });
      return result.rows;
    };
  };
}
