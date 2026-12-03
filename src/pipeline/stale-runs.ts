/**
 * Housekeeping at the start of a pipeline run: a `pipeline_runs` row still `running` hours after it
 * started belongs to a process that died (killed, rebooted, out of memory), so it is closed as failed
 * instead of showing as running on `/runs` forever.
 */
import { and, eq, lt, sql } from "drizzle-orm";
import { db, pipelineRuns } from "../db";

/** Far longer than any real run takes, so a run still going is never closed under its own feet. */
export const STALE_RUN_HOURS = 6;

/**
 * Age past which a `running` row no longer blocks a new run, shared by the run button and `runPipeline`:
 * `pipeline_runs_one_running` admits one running row per day, so a dead row must be closed before a rerun.
 */
export const BLOCKING_RUN_HOURS = 3;

/** Closes every run left `running` for more than `hours`. Returns how many were closed. */
export async function sweepStaleRuns(now: Date = new Date(), hours: number = STALE_RUN_HOURS): Promise<number> {
  const { cutoff, values } = abandonedRun(now, hours);
  const closed = await db.update(pipelineRuns).set(values)
    .where(and(eq(pipelineRuns.status, "running"), lt(pipelineRuns.startedAt, cutoff)))
    .returning({ id: pipelineRuns.id });
  if (closed.length > 0) console.warn(`[Pipeline] Closed ${closed.length} abandoned run(s) left running`);
  return closed.length;
}

/** The same stale policy for both tenancy modes. The caller must add the owner predicate. */
export function abandonedRun(now: Date, hours: number = STALE_RUN_HOURS) {
  return {
    cutoff: new Date(now.getTime() - hours * 3_600_000).toISOString(),
    values: {
      status: "failed",
      failedStep: "abandoned",
      stepErrors: [{
        step: "abandoned",
        attempt: 1,
        error: `Still running after ${hours} hours; the process most likely died`,
        ts: now.toISOString(),
      }],
      completedAt: now.toISOString(),
      durationMs: sql`extract(epoch from (${now.toISOString()}::timestamptz - ${pipelineRuns.startedAt})) * 1000`,
    },
  };
}
