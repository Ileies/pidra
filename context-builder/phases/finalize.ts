// Phase 4 (called by run.ts): seeds contacts/rule notes, stores the document and marks the run
// completed. runDbSeeding is also the whole of --seed-only.
import { logError } from "../errors";
import { getTokens, stopProgress, updateProgress } from "../progress";
import { finalizeRun } from "../run-tracking";
import { batchContacts } from "../pipeline/batch-contacts";
import type { EmailExtraction } from "../pipeline/extract-email";
import type { NoteExtraction } from "../pipeline/extract-note";
import type { SynthesisResult } from "../pipeline/synthesize";
import { seedContacts, seedRuleNotes } from "../output/db-writer";
import type { TenantId } from "../../src/db/tenant-id";
import { buildDocument } from "../output/builder";
import type { RunCtx } from "./context";
import type { Fetched } from "./fetch";

/**
 * Seeds each target independently: a failure writing one must not silently skip the other.
 */
export async function runDbSeeding(
  user: TenantId,
  contactProfiles: ReturnType<typeof batchContacts>,
  noteExtractions: NoteExtraction[],
): Promise<void> {
  for (const [label, seed] of [
    ["db-seed:contacts", () => seedContacts(user, contactProfiles)],
    ["db-seed:rule-notes", () => seedRuleNotes(user, noteExtractions)],
  ] as const) {
    try {
      await seed();
    } catch (err) {
      await logError(`phase:${label}`, err);
    }
  }
}

/** Seeds the target tables and records the run with its document. Returns the item count. */
export async function finalizePhase(
  ctx: RunCtx,
  fetched: Pick<Fetched, "taskItems" | "githubRepos">,
  extracted: { emailExtractions: EmailExtraction[]; noteExtractions: NoteExtraction[] },
  synthesis: { parts: Omit<SynthesisResult, "fullContext">; fullContext: string },
): Promise<{ totalIndexed: number }> {
  const { user, state, dbRunId, today } = ctx;
  const { emailExtractions, noteExtractions } = extracted;

  await runDbSeeding(user, batchContacts(emailExtractions), noteExtractions);
  state.phases.dbSeed.done = true;
  updateProgress(state);

  const totalIndexed = emailExtractions.length + noteExtractions.length + fetched.githubRepos.length + fetched.taskItems.length;

  if (dbRunId) {
    // The document column is how every downstream reader finds the harvest, so a failed synthesis
    // (empty fullContext) records null rather than an unreadable document.
    const document = synthesis.fullContext ? buildDocument({ ...synthesis.parts, fullContext: synthesis.fullContext }, today) : null;
    await finalizeRun(user, dbRunId, {
      itemsIndexed: totalIndexed,
      document,
      tokens: getTokens(),
    });
  }

  stopProgress();
  return { totalIndexed };
}
