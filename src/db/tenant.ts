// Short, explicit account-scoped transactions for pipeline stores. No provider work in a callback.
import { sql } from "drizzle-orm";
import { db } from "./index";
import { requireTenantId, type TenantId } from "./tenant-id";

export type TenantTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Start a bounded DB unit with a verified tenant ID. Only use the provided tx in the callback:
 * an ambient pool query is not scoped. Do not retain the tx or call an external service in it.
 */
export async function withPipelineUser<T>(user: TenantId, work: (tx: TenantTransaction) => Promise<T>): Promise<T> {
  const tenantId = requireTenantId(user);
  return db.transaction(async (tx) => {
    const [role] = await tx.execute<{ authorized: boolean }>(sql`
      select not (r.rolsuper or r.rolbypassrls) as authorized,
             pg_catalog.set_config('app.user_id', ${tenantId}, true),
             pg_catalog.set_config('statement_timeout', '10000', true),
             pg_catalog.set_config('lock_timeout', '2000', true),
             pg_catalog.set_config('idle_in_transaction_session_timeout', '5000', true)
      from pg_catalog.pg_roles r where r.rolname = current_user
    `);
    if (!role?.authorized) throw new Error("The scoped database role must not bypass row-level security");
    return work(tx);
  });
}
