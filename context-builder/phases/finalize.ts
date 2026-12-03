// Phase 4 (called by run.ts): writes the archival output files, seeds contacts/rule notes,
// marks the run completed and clears the checkpoint. runDbSeeding is also the whole of --seed-only.
import { clearCheckpoint } from "../checkpoint";
import { logError } from "../errors";
import { stopProgress, updateProgress } from "../progress";
import { finalizeRun } from "../run-tracking";
import { batchContacts } from "../pipeline/batch-contacts";
import type { EmailExtraction } from "../pipeline/extract-email";
import type { NoteExtraction } from "../pipeline/extract-note";
import type { SynthesisResult } from "../pipeline/synthesize";
import { seedContacts, seedRuleNotes } from "../output/db-writer";
import type { TenantId } from "../../src/db/tenant-id";
import { writeOutputFiles, type ContextDocument } from "../output/builder";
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

/** Writes the output files, seeds the target tables, records the run and clears the checkpoint. Returns the item count and the markdown path. */
export async function finalizePhase(
  ctx: RunCtx,
  fetched: Pick<Fetched, "taskItems" | "githubRepos">,
  extracted: { emailExtractions: EmailExtraction[]; noteExtractions: NoteExtraction[] },
  synthesis: { parts: Omit<SynthesisResult, "fullContext">; fullContext: string },
): Promise<{ totalIndexed: number; mdPath: string }> {
  const { user, state, config, dbRunId, today } = ctx;
  const { emailExtractions, noteExtractions } = extracted;

  let jsonPath = "";
  let mdPath = "";
  let document: ContextDocument | null = null;
  try {
    const paths = await writeOutputFiles({ ...synthesis.parts, fullContext: synthesis.fullContext }, config.outputDir, today);
    jsonPath = paths.jsonPath;
    mdPath = paths.mdPath;
    document = paths.document;
  } catch (err) {
    await logError("phase:output", err);
  }

  await runDbSeeding(user, batchContacts(emailExtractions), noteExtractions);
  state.phases.dbSeed.done = true;
  updateProgress(state);

  const totalIndexed = emailExtractions.length + noteExtractions.length + fetched.githubRepos.length + fetched.taskItems.length;

  if (dbRunId) {
    // The document column is how every downstream reader finds the harvest, so a failed synthesis
    // (empty fullContext) records null rather than an unreadable document.
    const usable = synthesis.fullContext ? document : null;
    await finalizeRun(user, dbRunId, {
      itemsIndexed: totalIndexed,
      outputPath: usable && jsonPath ? jsonPath : null,
      document: usable,
    });
  }

  await clearCheckpoint();
  stopProgress();
  return { totalIndexed, mdPath };
}
