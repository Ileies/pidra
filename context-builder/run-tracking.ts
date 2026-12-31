// DB access for context_builder_runs (run lifecycle: running -> completed|failed) and
// context_builder_indexed_items (per-item skip set plus the stored extraction JSON in `data`).
// Used by run.ts and the phases; a row left "running" is what makes the next plain run a resume.
// Every function names the account whose harvest it reads or writes.
import { withPipelineUser } from "../src/db/tenant";
import type { TenantId } from "../src/db/tenant-id";
import { contextBuilderRuns, contextBuilderIndexedItems } from "../src/db/schema";
import { eq, and, count, desc } from "drizzle-orm";
import { pickSections } from "../src/pipeline/long-term-context";
import type { ContextDocument } from "./output/builder";
import type { CheckpointState } from "./checkpoint";
import type { ErrorEntry } from "./errors";
import type { EmailExtraction } from "./pipeline/extract-email";
import type { NoteExtraction } from "./pipeline/extract-note";

/**
 * The five numbered sections the daily pipeline routes the document by. `pickSections` splits on
 * `# N.` headings, so a document that answers with anything else reaches synthesis as an empty
 * string - which is exactly what the 2026-09-11 update run produced, and what made every briefing
 * after it run with `context doc 0 chars` while the run was recorded as completed.
 */
const REQUIRED_SECTIONS = ["1", "2", "3", "4", "5"];

/** Required `# N.` headings absent from `doc` (empty array = contract satisfied). Used by phases/synthesize.ts and loadPreviousDocument. */
export function missingSections(doc: string): string[] {
  return REQUIRED_SECTIONS.filter((n) => !pickSections(doc, n));
}

/** "update" once any completed run exists (or forced), else "full". `forceFull` wins. */
export async function detectMode(user: TenantId, forceFull: boolean, forceUpdate: boolean): Promise<"full" | "update"> {
  if (forceFull) return "full";

  const [lastRun] = await withPipelineUser(user, (tx) => tx
    .select()
    .from(contextBuilderRuns)
    .where(and(eq(contextBuilderRuns.userId, user), eq(contextBuilderRuns.status, "completed")))
    .orderBy(desc(contextBuilderRuns.startedAt))
    .limit(1));

  return (lastRun || forceUpdate) ? "update" : "full";
}

/** Whether `user` has a finished harvest: what separates the monthly delta from a first build. */
export async function hasCompletedRun(user: TenantId): Promise<boolean> {
  const [row] = await withPipelineUser(user, (tx) => tx
    .select({ id: contextBuilderRuns.id })
    .from(contextBuilderRuns)
    .where(and(eq(contextBuilderRuns.userId, user), eq(contextBuilderRuns.status, "completed")))
    .limit(1));
  return !!row;
}

/** Item IDs already indexed for `source` ("email" | "keep") across all runs: the update-mode skip set. */
export async function getSkipSet(user: TenantId, source: string): Promise<Set<string>> {
  const rows = await withPipelineUser(user, (tx) => tx
    .select({ itemId: contextBuilderIndexedItems.itemId })
    .from(contextBuilderIndexedItems)
    .where(and(eq(contextBuilderIndexedItems.userId, user), eq(contextBuilderIndexedItems.source, source))));
  return new Set(rows.map((r) => r.itemId));
}

// A run that died mid-way (crash, OOM-kill, watchdog trip) leaves its row status="running"
// forever. This finds the newest one so run.ts can continue it (the resume mode).
// The tokens are what it had spent so far, for the resumed build to go on counting from.
export async function getResumableRun(user: TenantId): Promise<{ id: string; mode: "full" | "update"; tokensIn: number; tokensOut: number } | null> {
  const [row] = await withPipelineUser(user, (tx) => tx
    .select({ id: contextBuilderRuns.id, mode: contextBuilderRuns.mode, tokensIn: contextBuilderRuns.sonnetTokensIn, tokensOut: contextBuilderRuns.sonnetTokensOut })
    .from(contextBuilderRuns)
    .where(and(eq(contextBuilderRuns.userId, user), eq(contextBuilderRuns.status, "running")))
    .orderBy(desc(contextBuilderRuns.startedAt), desc(contextBuilderRuns.id))
    .limit(1));
  if (!row) return null;
  return { id: row.id, mode: row.mode === "update" ? "update" : "full", tokensIn: row.tokensIn ?? 0, tokensOut: row.tokensOut ?? 0 };
}

export async function markStaleRunningAsFailed(user: TenantId): Promise<void> {
  await withPipelineUser(user, (tx) => tx.update(contextBuilderRuns)
    .set({ status: "failed", completedAt: new Date().toISOString() })
    .where(and(eq(contextBuilderRuns.userId, user), eq(contextBuilderRuns.status, "running"))));
}

export async function markRunFailed(user: TenantId, id: string): Promise<void> {
  await withPipelineUser(user, (tx) => tx.update(contextBuilderRuns)
    .set({ status: "failed", completedAt: new Date().toISOString() })
    .where(and(eq(contextBuilderRuns.userId, user), eq(contextBuilderRuns.id, id))));
}

export async function createRun(user: TenantId, mode: "full" | "update"): Promise<string> {
  const [runRow] = await withPipelineUser(user, (tx) => tx
    .insert(contextBuilderRuns)
    .values({ userId: user, mode, status: "running" })
    .returning({ id: contextBuilderRuns.id }));
  return runRow.id;
}

/**
 * Only a `running` row takes a snapshot, so a flush that lands after the run ended cannot bring one back. Its token
 * counts also go into the row's own columns, which outlive the snapshot: a build that dies has still been paid for.
 */
export async function saveRunProgress(user: TenantId, id: string, progress: CheckpointState): Promise<void> {
  await withPipelineUser(user, (tx) => tx.update(contextBuilderRuns)
    .set({ progress, sonnetTokensIn: progress.openaiTokensIn, sonnetTokensOut: progress.openaiTokensOut })
    .where(and(eq(contextBuilderRuns.userId, user), eq(contextBuilderRuns.id, id), eq(contextBuilderRuns.status, "running"))));
}

/** Replaces the run's whole error log; `errors.ts` holds the full list. */
export async function saveRunErrors(user: TenantId, id: string, errorLog: ErrorEntry[]): Promise<void> {
  await withPipelineUser(user, (tx) => tx.update(contextBuilderRuns)
    .set({ errorLog })
    .where(and(eq(contextBuilderRuns.userId, user), eq(contextBuilderRuns.id, id))));
}

export async function loadRunErrors(user: TenantId, id: string): Promise<ErrorEntry[]> {
  const [row] = await withPipelineUser(user, (tx) => tx.select({ errorLog: contextBuilderRuns.errorLog }).from(contextBuilderRuns)
    .where(and(eq(contextBuilderRuns.userId, user), eq(contextBuilderRuns.id, id))));
  return row?.errorLog ?? [];
}

/**
 * Marks the run completed and clears its progress snapshot; false when it is not `running` for `user` (foreign, missing or already
 * finished), so a completed record is never rewritten. `document` null means synthesis produced
 * nothing usable, so loaders skip this row; a document that breaks the heading contract throws.
 */
export async function finalizeRun(
  user: TenantId,
  id: string,
  fields: { itemsIndexed: number; document: ContextDocument | null; tokens: { tokensIn: number; tokensOut: number } },
): Promise<boolean> {
  if (fields.document && missingSections(fields.document.fullContext).length > 0) {
    throw new Error("Context document is missing required headings");
  }
  const rows = await withPipelineUser(user, (tx) => tx
    .update(contextBuilderRuns)
    .set({
      status: "completed",
      completedAt: new Date().toISOString(),
      itemsIndexed: fields.itemsIndexed,
      document: fields.document,
      sonnetTokensIn: fields.tokens.tokensIn,
      sonnetTokensOut: fields.tokens.tokensOut,
      progress: null,
    })
    .where(and(eq(contextBuilderRuns.userId, user), eq(contextBuilderRuns.id, id), eq(contextBuilderRuns.status, "running")))
    .returning({ id: contextBuilderRuns.id }));
  return rows.length === 1;
}

// Resume: extractions already stored under this run's id (rows with non-null `data`), so the
// fetch/extract phases skip those items instead of paying for them twice.
export async function getPriorResults<T>(user: TenantId, dbRunId: string, source: string): Promise<{ skipIds: Set<string>; results: T[] }> {
  const rows = await withPipelineUser(user, (tx) => tx
    .select({ itemId: contextBuilderIndexedItems.itemId, data: contextBuilderIndexedItems.data })
    .from(contextBuilderIndexedItems)
    .where(and(
      eq(contextBuilderIndexedItems.userId, user),
      eq(contextBuilderIndexedItems.runId, dbRunId),
      eq(contextBuilderIndexedItems.source, source),
    )));

  const skipIds = new Set<string>();
  const results: T[] = [];
  for (const r of rows) {
    if (r.data) {
      skipIds.add(r.itemId);
      results.push(r.data as T);
    }
  }
  return { skipIds, results };
}

/** Every stored email and Keep extraction across all runs; feeds --from-index and --seed-only. */
export async function loadStoredExtractions(user: TenantId): Promise<{ emails: EmailExtraction[]; notes: NoteExtraction[] }> {
  const rows = await withPipelineUser(user, (tx) => tx
    .select({ source: contextBuilderIndexedItems.source, data: contextBuilderIndexedItems.data })
    .from(contextBuilderIndexedItems)
    .where(eq(contextBuilderIndexedItems.userId, user)));

  const emails: EmailExtraction[] = [];
  const notes: NoteExtraction[] = [];
  for (const row of rows) {
    if (!row.data) continue;
    if (row.source === "email") emails.push(row.data as EmailExtraction);
    else if (row.source === "keep") notes.push(row.data as NoteExtraction);
  }
  return { emails, notes };
}

/** How far back to look for a previous document worth patching before rebuilding from scratch. */
const PREVIOUS_RUN_CANDIDATES = 5;

/**
 * The document this run updates, and the item count it was built from.
 *
 * Not simply the newest completed run. That row may be an earlier update whose output missed the
 * heading contract, and patching a broken document forward only entrenches it: the run would be
 * recorded as completed, the pipeline would still find nothing, and each month would compound it.
 * So walk back until a run yields a document that parses, which is the same choice the daily
 * pipeline makes. Nothing usable in the window means a full rebuild, which is expensive but right.
 */
export async function loadPreviousDocument(user: TenantId): Promise<{ context: string; itemsIndexed: number }> {
  const runs = await withPipelineUser(user, (tx) => tx
    .select({
      document: contextBuilderRuns.document,
      itemsIndexed: contextBuilderRuns.itemsIndexed,
    })
    .from(contextBuilderRuns)
    .where(and(eq(contextBuilderRuns.userId, user), eq(contextBuilderRuns.status, "completed")))
    .orderBy(desc(contextBuilderRuns.startedAt))
    .limit(PREVIOUS_RUN_CANDIDATES));

  for (const run of runs) {
    // The document column is the harvest itself, written by whichever machine ran the build.
    if (!run.document) continue;
    const doc = run.document.fullContext ?? "";
    const missing = missingSections(doc);
    if (missing.length === 0) return { context: doc, itemsIndexed: run.itemsIndexed ?? 0 };
    console.warn(`[Synthesis] a previous run is missing section(s) ${missing.join(", ")} - looking further back`);
  }
  return { context: "", itemsIndexed: 0 };
}

export async function getTotalIndexedCount(user: TenantId): Promise<number> {
  const [row] = await withPipelineUser(user, (tx) => tx.select({ n: count() }).from(contextBuilderIndexedItems)
    .where(eq(contextBuilderIndexedItems.userId, user)));
  return Number(row?.n ?? 0);
}
