// Duplicate lookup shared by the ingest paths: which message ids this account already stored.
import { and, eq, inArray } from "drizzle-orm";
import { rawItems } from "../db";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";

const LOOKUP_BATCH = 128;

/** Which of `messageIds` already have a `raw_items` row of `user`, one short query per batch. */
export async function existingMessageIds(user: TenantId, messageIds: readonly string[]): Promise<Set<string>> {
  const known = new Set<string>();
  const ids = [...new Set(messageIds)];
  for (let i = 0; i < ids.length; i += LOOKUP_BATCH) {
    const batch = ids.slice(i, i + LOOKUP_BATCH);
    const rows = await withPipelineUser(user, (tx) => tx.select({ messageId: rawItems.messageId }).from(rawItems)
      .where(and(eq(rawItems.userId, user), inArray(rawItems.messageId, batch))));
    for (const row of rows) if (row.messageId) known.add(row.messageId);
  }
  return known;
}
