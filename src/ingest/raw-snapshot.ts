// Snapshot upsert of calendar and todo rows into `raw_items`, shared by the Google ingest and the local calendar rehearsal.
import { eq, sql } from "drizzle-orm";
import { rawItems } from "../db";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";

export interface SnapshotRow {
  messageId: string;
  rawContent: string;
  receivedAt: string | null;
}

/**
 * One short scoped unit that refreshes `rows` in place (`run_date` moves to `runDate`), keyed on the
 * account's `message_id`. A snapshot never overwrites a row of another source: a message id already
 * held by a different `source_type` fails the whole batch. A repeated id keeps its last row.
 * Returns the row id per message id.
 */
export async function upsertRawSnapshot(
  user: TenantId, runDate: string, sourceType: "calendar" | "todo", sourceName: string, rows: readonly SnapshotRow[],
): Promise<{ id: string; messageId: string }[]> {
  const unique = new Map(rows.map((row) => [row.messageId, row]));
  if (unique.size === 0) return [];
  const values = [...unique.values()].sort((a, b) => (a.messageId < b.messageId ? -1 : 1))
    .map((row) => ({ userId: user, runDate, sourceType, sourceName, messageId: row.messageId, rawContent: row.rawContent, receivedAt: row.receivedAt }));
  return withPipelineUser(user, async (tx) => {
    const written = await tx.insert(rawItems).values(values).onConflictDoUpdate({
      target: [rawItems.userId, rawItems.messageId],
      set: { runDate: sql`excluded.run_date`, rawContent: sql`excluded.raw_content`, receivedAt: sql`excluded.received_at` },
      setWhere: eq(rawItems.sourceType, sourceType),
    }).returning({ id: rawItems.id, messageId: rawItems.messageId });
    if (written.length !== values.length) throw new Error("A snapshot conflicted with an unrelated source");
    return written.map((row) => ({ id: row.id, messageId: row.messageId! }));
  });
}
