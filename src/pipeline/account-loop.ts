// The scheduled jobs' account loop: which accounts a job covers and how one account failing is
// kept from stopping the rest. Used by `src/job.ts`; nothing here reads a request.
import { and, count, eq, isNull } from "drizzle-orm";
import { listAccounts } from "../auth/accounts";
import { emailAccounts } from "../db/schema";
import { isOwnerAccount } from "../db/owner";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";
import { BudgetExceeded } from "../usage/account-budget";

/**
 * The accounts a job runs for: active, and either the owner or someone who has finished joining
 * (an invited account without a passkey has not signed in yet and must not cost a briefing). The
 * owner comes first, so a shared daily quota is spent on them before anyone else, then the
 * rest oldest first. Needs the `pidra_auth` directory functions (migration 0014).
 */
export async function listJobAccounts(): Promise<TenantId[]> {
  const accounts = await listAccounts();
  return accounts
    .filter((a) => a.status === "active" && (isOwnerAccount(a.user) || a.hasPasskey))
    .sort((a, b) => Number(isOwnerAccount(b.user)) - Number(isOwnerAccount(a.user)) || a.createdAt.getTime() - b.createdAt.getTime())
    .map((a) => a.user);
}

/** Whether the account has a mailbox that is switched on: the only source a Context Builder harvest has for a non-owner account. */
export async function hasEmailAccount(user: TenantId): Promise<boolean> {
  const [row] = await withPipelineUser(user, (tx) => tx.select({ n: count() }).from(emailAccounts)
    .where(and(eq(emailAccounts.userId, user), isNull(emailAccounts.disabledAt))));
  return (row?.n ?? 0) > 0;
}

export interface LoopResult {
  ran: number;
  skipped: number;
  failed: number;
}

/** A log label that names the account without printing an address: the first block of its id. */
export const accountLabel = (user: TenantId) => `account ${user.slice(0, 8)}`;

/**
 * Runs `work` for each account in turn (one after another: the Brave pacing queue, the shared
 * quota and the memory watchdog are all per process). One account throwing is logged and counted,
 * and the next one still runs; the caller decides whether `failed > 0` fails the job. The error is
 * printed by message only, since a provider error can echo private content.
 */
export async function forEachAccount(
  job: string, accounts: readonly TenantId[], work: (user: TenantId) => Promise<unknown>,
): Promise<LoopResult> {
  const result: LoopResult = { ran: 0, skipped: 0, failed: 0 };
  for (const user of accounts) {
    try {
      await work(user);
      result.ran++;
    } catch (err) {
      // A spent daily allowance is a skip on purpose, not a failure of the job.
      if (err instanceof BudgetExceeded) {
        result.skipped++;
        console.warn(`[job] ${job} skipped ${accountLabel(user)}: ${err.message}`);
      } else {
        result.failed++;
        console.error(`[job] ${job} failed for ${accountLabel(user)}:`, err instanceof Error ? err.message : "unknown error");
      }
    }
  }
  console.log(`[job] ${job}: ${result.ran} ran, ${result.skipped} skipped, ${result.failed} failed of ${accounts.length} accounts`);
  return result;
}
