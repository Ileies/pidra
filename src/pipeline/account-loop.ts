// The scheduled jobs' account loop: which accounts a job covers and how one account failing is
// kept from stopping the rest, with a second try for a briefing. Used by `src/job.ts`; nothing here reads a request.
import { and, count, eq, isNull } from "drizzle-orm";
import { listAccounts } from "../auth/accounts";
import { emailAccounts } from "../db/schema";
import { isOwnerAccount } from "../db/owner";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";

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
  /** The accounts `work` threw for, in the order they were tried. */
  failed: TenantId[];
}

/** A log label that names the account without printing an address: the first block of its id. */
export const accountLabel = (user: TenantId) => `account ${user.slice(0, 8)}`;

/**
 * Runs `work` for each account in turn (one after another: the Brave pacing queue
 * and the memory watchdog are per process). One account throwing is logged and counted,
 * and the next one still runs; the caller decides whether that fails the job. The error is
 * printed by message only, since a provider error can echo private content.
 */
export async function forEachAccount(
  job: string, accounts: readonly TenantId[], work: (user: TenantId) => Promise<unknown>,
): Promise<LoopResult> {
  const result: LoopResult = { ran: 0, failed: [] };
  for (const user of accounts) {
    try {
      await work(user);
      result.ran++;
    } catch (err) {
      result.failed.push(user);
      console.error(`[job] ${job} failed for ${accountLabel(user)}:`, err instanceof Error ? err.message : "unknown error");
    }
  }
  console.log(`[job] ${job}: ${result.ran} ran, ${result.failed.length} failed of ${accounts.length} accounts`);
  return result;
}

/**
 * `forEachAccount`, then once more for the accounts that failed, after everyone else has had their turn and
 * `beforeSecondTry` is done. Resolves to the accounts that failed both times. `work` must reuse what its first try stored;
 * `lastTry` tells it that nobody tries again.
 */
export async function forEachAccountTwice(
  job: string, accounts: readonly TenantId[], work: (user: TenantId, lastTry: boolean) => Promise<unknown>,
  beforeSecondTry: () => Promise<void> = async () => {},
): Promise<TenantId[]> {
  const first = await forEachAccount(job, accounts, (user) => work(user, false));
  if (first.failed.length === 0) return [];
  await beforeSecondTry();
  return (await forEachAccount(`${job} (second try)`, first.failed, (user) => work(user, true))).failed;
}
