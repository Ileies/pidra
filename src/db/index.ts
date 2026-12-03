import { drizzle } from "drizzle-orm/bun-sql";
import { and, eq, inArray } from "drizzle-orm";
import * as schema from "./schema";
import { relations } from "./relations";
import { isDisposableTenantTarget } from "./local-fixture-target";
import { withPipelineUser } from "./tenant";
import type { TenantId } from "./tenant-id";

// The Drizzle client (Bun SQL driver) and the re-exported schema (src/db/schema/*, source of truth
// for tables; see docs/schema-notes.md). Throws at import when DATABASE_URL is unset.
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is not set");

// Inspect the adapter's captured destination, not an environment variable that may change later.
export function usesDisposableTenantDatabase(): boolean {
  return !!connectionString && isDisposableTenantTarget(connectionString);
}

export const db = drizzle({ connection: connectionString, relations });

export * from "./schema";
export async function rawItemExists(user: TenantId, messageId: string): Promise<boolean> {
  const [row] = await withPipelineUser(user, (tx) => tx.select({ id: schema.rawItems.id }).from(schema.rawItems)
    .where(and(eq(schema.rawItems.userId, user), eq(schema.rawItems.messageId, messageId))).limit(1));
  return !!row;
}

/** Which of `messageIds` already have a `raw_items` row of `user`: one query instead of one per id. */
export async function existingMessageIds(user: TenantId, messageIds: string[]): Promise<Set<string>> {
  if (messageIds.length === 0) return new Set();
  const rows = await withPipelineUser(user, (tx) => tx.select({ messageId: schema.rawItems.messageId }).from(schema.rawItems)
    .where(and(eq(schema.rawItems.userId, user), inArray(schema.rawItems.messageId, messageIds))));
  return new Set(rows.map((r) => r.messageId!));
}
