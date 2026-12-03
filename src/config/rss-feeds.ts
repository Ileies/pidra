import { eq } from "drizzle-orm";
import { db, rssFeeds } from "../db";
import { withPipelineUser, type TenantTransaction } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";

export interface RssFeed {
  sourceName: string;
  url: string;
}

function readFeeds(db: Pick<TenantTransaction, "select">, owner: TenantId | "legacy") {
  return db.select({ sourceName: rssFeeds.sourceName, url: rssFeeds.url }).from(rssFeeds)
    .where(owner === "legacy" ? undefined : eq(rssFeeds.userId, owner));
}

/** Feed rows are shared by the dashboard editor and the next one-shot pipeline run. */
export async function loadRssFeeds(): Promise<RssFeed[]> {
  return readFeeds(db, "legacy");
}

/** These are the current account's saved feed URLs, not a shared feed or a fetch operation. */
export async function loadTenantRssFeeds(user: TenantId): Promise<RssFeed[]> {
  return withPipelineUser(user, (tx) => readFeeds(tx, user));
}
