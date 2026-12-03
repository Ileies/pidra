// Loads the Context Builder's harvest document (`context_builder_runs.document`) and splits it by
// `# N.` heading for the daily prompts. Used by phase3, news/run.ts, questions/reconcile.ts and
// context/lookup.ts; `pickSections` is also imported by context-builder/.
import { db, contextBuilderRuns } from "../db";
import { and, eq, desc } from "drizzle-orm";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { listActiveCorrections, type ActiveCorrection } from "../context/corrections";
import { ownerUserId } from "../db/owner";

export interface LongTermContext {
  /**
   * The user's corrections to the harvest. Injected alongside it rather than merged into it:
   * the harvested text is never rewritten, so the prompts are told the correction wins.
   */
  corrections: ActiveCorrection[];
  /** Document sections for the intel half of the briefing (interests, technical profile). */
  intelSections: string;
  /** Document sections for the personal half (identity, commitments, standing context). */
  personalSections: string;
  /**
   * The interests alone, for the fields news desk. Narrower than `intelSections` on purpose: that
   * call has a search engine attached, so it gets what the reader follows and nothing about who
   * they are or what they are building.
   */
  interestSections: string;
  generatedAt: string | null;
  /** Set when the document could not be loaded, so the pipeline can log it without failing. */
  problem: string | null;
}

/** How far back to look for a document that parses, before giving up and running without one. */
const CANDIDATE_RUNS = 5;
const CONTEXT_CANDIDATE = {
  document: contextBuilderRuns.document,
  completedAt: contextBuilderRuns.completedAt,
};
type HarvestedRun = Pick<typeof contextBuilderRuns.$inferSelect, "document" | "completedAt">;

// Which top-level sections of the context document go to which synthesis call. The document is
// written by the Context Builder with headings "# 1. Identity & Relationships" ... "# 5." (an
// interface, see CLAUDE.md). Splitting it means each call carries only what it can actually act on,
// rather than the whole ~11k-token document twice a day. Override with a comma-separated list of
// section numbers.
const INTEL_SECTIONS = process.env.PIPELINE_CONTEXT_SECTIONS_INTEL ?? "3,5";
const PERSONAL_SECTIONS = process.env.PIPELINE_CONTEXT_SECTIONS_PERSONAL ?? "1,2,4";
const INTEREST_SECTIONS = process.env.PIPELINE_CONTEXT_SECTIONS_NEWS ?? "3";

/** `spec` is a comma-separated list of section numbers ("1,2,4"). Returns "" when nothing matches. */
export function pickSections(doc: string, spec: string): string {
  const wanted = new Set(
    spec.split(",").map((s) => s.trim()).filter(Boolean),
  );
  if (wanted.size === 0 || !doc) return "";

  return doc
    .split(/^(?=# )/m)
    .filter((block) => {
      const heading = block.match(/^#\s*(\d+)\./);
      return heading ? wanted.has(heading[1]) : false;
    })
    .join("\n")
    .trim();
}

const EMPTY: LongTermContext = {
  corrections: [],
  intelSections: "",
  personalSections: "",
  interestSections: "",
  generatedAt: null,
  problem: null,
};

/**
 * Loads the Context Builder's output for injection into the daily synthesis prompts.
 *
 * The synthesised document lives in Postgres. It is not required: a missing one degrades the
 * briefing's personalisation but must never fail the run, so problems are reported via `problem`
 * for the caller to log. The standing rules are notes and reach the prompts with the other notes.
 */
export async function loadLongTermContext(): Promise<LongTermContext> {
  const corrections = await listActiveCorrections(ownerUserId());

  // Newest first, but not *only* the newest. An update run writes a patch document - one
  // "# Updated Personal Context" title over "## 1." topic headings that change from run to run -
  // whereas a full run writes the "# 1." to "# 5." structure `pickSections` is built to read. The
  // patch is a legitimate artefact, it is simply not a replacement for the document, and taking
  // the latest row blindly meant the 2026-09-11 update silently displaced the 2026-09-10 harvest
  // and the briefing synthesised on nothing. So a candidate has to actually yield sections to win.
  const runs = await db
    .select(CONTEXT_CANDIDATE)
    .from(contextBuilderRuns)
    .where(eq(contextBuilderRuns.status, "completed"))
    .orderBy(desc(contextBuilderRuns.startedAt))
    .limit(CANDIDATE_RUNS);

  return resolveHarvestedContext(runs, corrections);
}

/** Uses exactly the same document-heading contract, with no account-less fallback or process cache. */
export async function loadTenantLongTermContext(user: TenantId): Promise<LongTermContext> {
  const [runs, corrections] = await Promise.all([
    withPipelineUser(user, (tx) => tx.select(CONTEXT_CANDIDATE).from(contextBuilderRuns)
      .where(and(eq(contextBuilderRuns.userId, user), eq(contextBuilderRuns.status, "completed")))
      .orderBy(desc(contextBuilderRuns.startedAt)).limit(CANDIDATE_RUNS)),
    listActiveCorrections(user),
  ]);
  return resolveHarvestedContext(runs, corrections);
}

function resolveHarvestedContext(runs: HarvestedRun[], corrections: ActiveCorrection[]): LongTermContext {
  if (runs.length === 0) {
    return { ...EMPTY, corrections, problem: "no completed Context Builder run" };
  }

  const problems: string[] = [];

  for (const run of runs) {
    // The document column is the harvest itself, written by whichever machine ran the build. The
    // archival files on disk are never read.
    if (!run.document) {
      problems.push("a completed run recorded no document");
      continue;
    }

    const doc = run.document.fullContext ?? "";
    const intelSections = pickSections(doc, INTEL_SECTIONS);
    const personalSections = pickSections(doc, PERSONAL_SECTIONS);

    if (!intelSections && !personalSections) {
      problems.push("a run yielded no usable sections");
      continue;
    }

    return {
      corrections,
      intelSections,
      personalSections,
      interestSections: pickSections(doc, INTEREST_SECTIONS),
      generatedAt: run.document.generatedAt ?? run.completedAt ?? null,
      // A fallback still worked, but the newest harvest did not, and that is worth seeing.
      problem: problems.length > 0 ? `fell back past ${problems.length} run(s): ${problems.join("; ")}` : null,
    };
  }

  return {
    ...EMPTY,
    corrections,
    problem: `no usable context document in the last ${runs.length} run(s): ${problems.join("; ")}`,
  };
}

/** One load shared by everything in a run; a failed load is not cached, so a retry reads again. */
export function shareLongTermContext(): () => Promise<LongTermContext> {
  return shareOneRun(loadLongTermContext);
}

export function shareTenantLongTermContext(user: TenantId): () => Promise<LongTermContext> {
  return shareOneRun(() => loadTenantLongTermContext(user));
}

function shareOneRun(load: () => Promise<LongTermContext>): () => Promise<LongTermContext> {
  let cached: Promise<LongTermContext> | null = null;
  return () => cached ??= load().catch((err) => {
    cached = null;
    throw err;
  });
}
