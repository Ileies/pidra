import { eq } from "drizzle-orm";
import { rssFeeds } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";

export interface RssFeed {
  sourceName: string;
  url: string;
}

/** The account's saved feed URLs (shared by the dashboard editor and the next pipeline run), not a fetch operation. */
export async function loadRssFeeds(user: TenantId): Promise<RssFeed[]> {
  return withPipelineUser(user, (tx) => tx.select({ sourceName: rssFeeds.sourceName, url: rssFeeds.url }).from(rssFeeds)
    .where(eq(rssFeeds.userId, user)));
}
