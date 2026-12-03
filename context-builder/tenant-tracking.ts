// Tenant-only Context Builder operations. This is not a connector or production job entry point.
import { and, desc, eq } from "drizzle-orm";
import { contextBuilderIndexedItems, contextBuilderRuns } from "../src/db/schema";
import { type TenantId } from "../src/db/tenant-id";
import { withPipelineUser } from "../src/db/tenant";
import { missingSections } from "./run-tracking";
import type { ContextDocument } from "./output/builder";

type Mode = "full" | "update";

export async function startTenantHarvest(user: TenantId, mode: Mode): Promise<string> {
  const [row] = await withPipelineUser(user, (tx) => tx.insert(contextBuilderRuns)
    .values({ userId: user, mode, status: "running" }).returning({ id: contextBuilderRuns.id }));
  return row.id;
}

/** Does not use (or write) any checkpoint file. Completed records are not editable here. */
export async function completeTenantHarvest(user: TenantId, id: string, document: ContextDocument | null, itemsIndexed: number) {
  if (document && missingSections(document.fullContext).length > 0) throw new Error("Context document is missing required headings");
  const rows = await withPipelineUser(user, (tx) => tx.update(contextBuilderRuns).set({
    status: "completed", completedAt: new Date().toISOString(), itemsIndexed, document,
  }).where(and(eq(contextBuilderRuns.userId, user), eq(contextBuilderRuns.id, id),
    eq(contextBuilderRuns.status, "running"))).returning({ id: contextBuilderRuns.id }));
  return rows.length === 1;
}

export async function getTenantResumableHarvest(user: TenantId): Promise<{ id: string; mode: Mode } | null> {
  const [row] = await withPipelineUser(user, (tx) => tx.select({ id: contextBuilderRuns.id, mode: contextBuilderRuns.mode })
    .from(contextBuilderRuns).where(and(eq(contextBuilderRuns.userId, user), eq(contextBuilderRuns.status, "running")))
    .orderBy(desc(contextBuilderRuns.startedAt), desc(contextBuilderRuns.id)).limit(1));
  return row ? { id: row.id, mode: row.mode === "update" ? "update" : "full" } : null;
}

export async function getTenantHarvestSkipSet(user: TenantId, source: string): Promise<Set<string>> {
  const rows = await withPipelineUser(user, (tx) => tx.select({ id: contextBuilderIndexedItems.itemId })
    .from(contextBuilderIndexedItems).where(and(eq(contextBuilderIndexedItems.userId, user), eq(contextBuilderIndexedItems.source, source))));
  return new Set(rows.map(({ id }) => id));
}
