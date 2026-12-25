// The account's own Brave API key and its daily count, both on `user_settings`. Every Brave request
// goes through `reserveBraveCall`; there is no key for the whole installation and no shared quota.
import { and, eq, isNotNull, lt, or, sql } from "drizzle-orm";
import { decryptSecret } from "../config/crypto";
import { userSettings } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";
import { loadPackage } from "../usage/entitlements";
import { utcDay } from "../util/time";

/** Also the upper bound of `user_settings_brave_calls_range`: raising it needs a migration. */
export const DAILY_LIMIT = 30;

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

/**
 * Takes one of `user`'s calls for the UTC day and returns the key to make it with. Atomic across
 * processes. Throws `BraveKeyMissing` without a key, and an error once the day's calls are spent.
 */
export async function reserveBraveCall(user: TenantId): Promise<string> {
  const day = utcDay();
  const [row] = await withPipelineUser(user, (tx) => tx.update(userSettings)
    .set({
      braveCalls: sql`CASE WHEN ${userSettings.braveCallsDay} = ${day}::date THEN ${userSettings.braveCalls} + 1 ELSE 1 END`,
      braveCallsDay: day,
    })
    .where(and(
      eq(userSettings.userId, user),
      isNotNull(userSettings.braveApiKey),
      or(sql`${userSettings.braveCallsDay} IS DISTINCT FROM ${day}::date`, lt(userSettings.braveCalls, DAILY_LIMIT)),
    ))
    .returning({ key: userSettings.braveApiKey }));
  if (row?.key) return decryptSecret(row.key);
  if (!(await hasBraveKey(user))) throw new BraveKeyMissing();
  throw new Error(`Brave Search daily limit of ${DAILY_LIMIT} requests reached`);
}
