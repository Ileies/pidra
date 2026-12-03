/**
 * Housekeeping at the start of a pipeline run: a `pipeline_runs` row still `running` hours after it
 * started belongs to a process that died (killed, rebooted, out of memory), so it is closed as failed
 * instead of showing as running on `/runs` forever. The sweep itself is `sweepTenantStaleRuns`
 * (`tenant-run-store.ts`); this module owns the shared policy.
 */
import { sql } from "drizzle-orm";
import { pipelineRuns } from "../db";

/** Far longer than any real run takes, so a run still going is never closed under its own feet. */
export const STALE_RUN_HOURS = 6;

/**
 * Age past which a `running` row no longer blocks a new run, shared by the run button and `runPipeline`:
 * `pipeline_runs_one_running` admits one running row per day, so a dead row must be closed before a rerun.
 */
export const BLOCKING_RUN_HOURS = 3;

/** The one stale policy for every run. The caller must add the owner predicate. */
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
