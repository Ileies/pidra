// Phase 2: extraction (stage one of the two-stage split, docs/architecture-rules.md). Loads the
// account's `raw_items`, prompts and notes through the scoped store (`tenant-extraction-store.ts`),
// then runs `runExtractionCore` (phase2-core.ts). Called by `run.ts`; the rows are judged next by `gate.ts` in Phase 3.
import { baseline } from "../ai/prompt-catalog";
import { extractJson } from "../ai/openai";
import type { TenantId } from "../db/tenant-id";
import { setDetail } from "../util/trace";
import { runExtractionCore, type ExtractionCounts, type ExtractionModel } from "./phase2-core";
import { loadTenantExtractionInputs, tenantExtractionPersistence } from "./tenant-extraction-store";

export async function runPhase2(user: TenantId, runDate: string): Promise<ExtractionCounts> {
  console.log(`[Phase 2] Starting extraction for ${runDate}`);

  // The code baselines are the default; an active `prompt_versions` row of this account replaces one.
  const inputs = await loadTenantExtractionInputs(user, runDate, {
    extraction: baseline("extraction").text,
    personalClassification: baseline("personal_classification").text,
  });

  // Every reading call, the skims of a crowded mailbox included, may use the standard tier once flex has stopped answering.
  const model: ExtractionModel = (system, content, options) => extractJson(system, content, { ...options, standardWhenSilent: true });
  const counts = await runExtractionCore(runDate, inputs, tenantExtractionPersistence(user, runDate), model, {
    onQueue: ({ items, skipped, passthrough }) => {
      if (passthrough > 0) {
        console.log(`[Phase 2] ${passthrough} item(s) need no extraction (todo/calendar/news desk) - read directly by Phase 3`);
      }
      if (skipped > 0) console.log(`[Phase 2] Skipping ${skipped} items from disabled sources`);
      console.log(`[Phase 2] ${items} items to extract`);
    },
    onItemFailure: (id, error) => console.error(`Extraction failed for item ${id}:`, error),
    onSkimFailure: (error) => console.error("[Phase 2] A skim call failed, its mails are read in full:", error),
  });
  setDetail(counts);
  if (counts.skimmed > 0) console.log(`[Phase 2] ${counts.skimmed} of ${counts.items} items were judged without reading them in full (mail-reading.ts)`);
  console.log(`[Phase 2] Extraction complete (${counts.failed}/${counts.items} failed)`);
  return counts;
}
