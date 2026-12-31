// Operator command: runs usage-30d.sql once per account on the database in DATABASE_URL and prints one JSON array for
// cost.ts. Reads only, in a read-only transaction. Accounts are numbered, never named: no address or id is printed.
import { sql } from "drizzle-orm";
import { listAccounts } from "../../src/auth/accounts";
import { isOwnerAccount } from "../../src/db/owner";
import { withPipelineUser } from "../../src/db/tenant";
import type { TenantId } from "../../src/db/tenant-id";

const QUERY = await Bun.file(new URL("./usage-30d.sql", import.meta.url)).text();

/** The aggregate of one account: the query reads the account from the scope `withPipelineUser` sets. */
export async function accountUsage(user: TenantId): Promise<unknown> {
  const [row] = await withPipelineUser(user, async (tx) => {
    await tx.execute(sql`SET TRANSACTION READ ONLY`);
    return tx.execute<{ usage: unknown }>(sql.raw(QUERY));
  });
  return typeof row?.usage === "string" ? JSON.parse(row.usage) : row?.usage;
}

if (import.meta.main) {
  const accounts = (await listAccounts()).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const report = [];
  let invited = 0;
  for (const { user, package: pkg } of accounts) {
    const owner = isOwnerAccount(user);
    report.push({ account: owner ? "owner" : `account ${++invited}`, package: pkg.id, usage: await accountUsage(user) });
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}
