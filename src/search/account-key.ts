// The account's own Brave API key and its daily count, both on `user_settings`. Every Brave request
// goes through `reserveBraveCall`; there is no key for the whole installation and no shared quota.
import { and, count, eq, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { decryptSecret } from "../config/crypto";
import { pipelineRuns, userSettings } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";
import { SEARCH_BUDGET } from "../news/config";
import { loadPackage } from "../usage/entitlements";
import { utcDay } from "../util/time";
import { currentRunId } from "../util/trace";

/** Also the upper bound of `user_settings_brave_calls_range`: raising it needs a migration. */
export const DAILY_LIMIT = 30;

/** What a full briefing searches: every news desk's rounds plus Section 1's two slots (`slots.ts`). */
const BRIEFING_CALLS = Object.values(SEARCH_BUDGET).flat().reduce((total, calls) => total + calls, 0) + 2;

/** The account has stored no key. An expected state, not a fault: callers that can do without a search check `canUseNews` or `canSearchWeb` first. */
export class BraveKeyMissing extends Error {
  constructor() {
    super("No Brave API key is stored. Add one under Settings to search the web");
  }
}

export async function hasBraveKey(user: TenantId): Promise<boolean> {
  const [row] = await withPipelineUser(user, (tx) => tx.select({ id: userSettings.userId }).from(userSettings)
    .where(and(eq(userSettings.userId, user), isNotNull(userSettings.braveApiKey))).limit(1));
  return row !== undefined;
}

/** Whether `user`'s briefing has a News section: part of its package, and a key to search with. */
export const canUseNews = async (user: TenantId): Promise<boolean> => (await loadPackage(user)).news && hasBraveKey(user);

/** Whether `user` can search the web outside the news desks: part of its package, and a key to search with. */
export const canSearchWeb = async (user: TenantId): Promise<boolean> => (await loadPackage(user)).webSearch && hasBraveKey(user);

/** Whether `day`'s briefing still needs its calls: until it is written, or until both tries of the job (`briefings`, src/job.ts) have failed. */
async function briefingPending(user: TenantId, day: string): Promise<boolean> {
  const finished = await withPipelineUser(user, (tx) => tx.select({ status: pipelineRuns.status, n: count() }).from(pipelineRuns)
    .where(and(eq(pipelineRuns.userId, user), eq(pipelineRuns.runDate, day), inArray(pipelineRuns.status, ["completed", "failed"])))
    .groupBy(pipelineRuns.status));
  return !finished.some(({ status, n }) => status === "completed" || n >= 2);
}

/**
 * Takes one of `user`'s calls for the UTC day and returns the key to make it with. Atomic across
 * processes. Throws `BraveKeyMissing` without a key, and an error once the day's calls are spent. A search outside
 * a briefing run gets only what the day's briefing does not need, as long as that is still to come: the day
 * starts hours before the job, and a night of searching must not cost the reader the morning's news.
 */
export async function reserveBraveCall(user: TenantId): Promise<string> {
  const day = utcDay();
  const held = currentRunId() === null && await briefingPending(user, day);
  const limit = held ? DAILY_LIMIT - BRIEFING_CALLS : DAILY_LIMIT;
  const [row] = await withPipelineUser(user, (tx) => tx.update(userSettings)
    .set({
      braveCalls: sql`CASE WHEN ${userSettings.braveCallsDay} = ${day}::date THEN ${userSettings.braveCalls} + 1 ELSE 1 END`,
      braveCallsDay: day,
    })
    .where(and(
      eq(userSettings.userId, user),
      isNotNull(userSettings.braveApiKey),
      or(sql`${userSettings.braveCallsDay} IS DISTINCT FROM ${day}::date`, lt(userSettings.braveCalls, limit)),
    ))
    .returning({ key: userSettings.braveApiKey }));
  if (row?.key) return decryptSecret(row.key);
  if (!(await hasBraveKey(user))) throw new BraveKeyMissing();
  if (held) throw new Error("The remaining web searches are kept for today's briefing. They are free again once it is written");
  throw new Error(`Brave Search daily limit of ${DAILY_LIMIT} requests reached`);
}
