// Phase 2: extraction (stage one of the two-stage split, docs/architecture-rules.md). Single-owner
// adapter: loads today's `raw_items`, prompts and notes, then runs `runExtractionCore` (phase2-core.ts)
// against the global tables. Called by `run.ts`; the rows are judged next by `gate.ts` in Phase 3.
import { contacts, db, extractions, rawItems, sourceQuality } from "../db";
import { recordLoads } from "../notes/loads";
import { selectStepNotes } from "../notes/select";
import { resolveActivePrompts } from "../ai/active-prompts";
import { ownerUserId } from "../db/owner";
import { extractJson } from "../ai/openai";
import { loadEmailAccounts } from "../config/email-accounts";
import { eq, isNull, sql } from "drizzle-orm";
import { setDetail } from "../util/trace";
import { runExtractionCore, type ExtractionItem, type ExtractionValues } from "./phase2-core";

async function hasSuccessfulExtraction(rawItemId: string): Promise<boolean> {
  const rows = await db
    .select({ aiFailed: extractions.aiFailed })
    .from(extractions)
    .where(eq(extractions.rawItemId, rawItemId));
  return rows.some((row) => row.aiFailed !== true);
}

async function saveExtraction(item: ExtractionItem, values: ExtractionValues[], succeeded: boolean): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Serialise overlapping runs for this item. The second run keeps the first run's IDs,
    // which may already be referenced by a report, an action or feedback.
    await tx.execute(sql`SELECT id FROM raw_items WHERE id = ${item.id} FOR UPDATE`);
    const existing = await tx
      .select({ aiFailed: extractions.aiFailed })
      .from(extractions)
      .where(eq(extractions.rawItemId, item.id));
    if (existing.some((row) => row.aiFailed !== true)) return true;

    // A failed attempt is one placeholder. Replace it and the new result in one transaction,
    // so a retry cannot leave half of a newsletter's stories behind.
    if (existing.length > 0) {
      await tx.delete(extractions).where(eq(extractions.rawItemId, item.id));
    }
    await tx.insert(extractions).values(values);
    return succeeded;
  });
}

export async function runPhase2(runDate: string): Promise<void> {
  console.log(`[Phase 2] Starting extraction for ${runDate}`);

  const accounts = await loadEmailAccounts(ownerUserId());
  const accountInstructions = new Map(accounts.map((a) => [a.user, a.customInstructions ?? null]));

  const prompts = await resolveActivePrompts(ownerUserId());
  const [knownContacts, noteRows] = await Promise.all([
    db
      .select({ identifier: contacts.identifier, name: contacts.name, relationship: contacts.relationship, contextNotes: contacts.contextNotes })
      .from(contacts)
      .where(isNull(contacts.removedAt)),
    selectStepNotes(ownerUserId(), "classify", runDate),
  ]);

  const disabledRows = await db
    .select({ sourceName: sourceQuality.sourceName })
    .from(sourceQuality)
    .where(eq(sourceQuality.isActive, false));
  const disabledSources = new Set(disabledRows.map((r) => r.sourceName));

  const items = await db.select().from(rawItems).where(eq(rawItems.runDate, runDate));

  const counts = await runExtractionCore(runDate, {
    items, disabledSources, accountInstructions, knownContacts, noteRows,
    prompts: { extraction: prompts.extraction.text, personalClassification: prompts.personal_classification.text },
  }, {
    hasSuccessful: (item) => hasSuccessfulExtraction(item.id),
    save: saveExtraction,
    recordLoads: (noteIds) => recordLoads(ownerUserId(), "classify", runDate, noteIds.map((id) => ({ id }))),
  }, extractJson, {
    onQueue: ({ items, skipped, passthrough }) => {
      if (passthrough > 0) {
        console.log(`[Phase 2] ${passthrough} item(s) need no extraction (todo/calendar/news desk) - read directly by Phase 3`);
      }
      if (skipped > 0) console.log(`[Phase 2] Skipping ${skipped} items from disabled sources`);
      console.log(`[Phase 2] ${items} items to extract`);
    },
    onItemFailure: (id, error) => console.error(`Extraction failed for item ${id}:`, error),
  });
  setDetail(counts);
  console.log(`[Phase 2] Extraction complete (${counts.failed}/${counts.items} failed)`);
}
