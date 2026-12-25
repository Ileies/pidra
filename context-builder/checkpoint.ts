// Progress snapshot written to context_builder_runs.progress by run.ts (every 2s) and the watchdog, for
// the dashboard. The builder never reads it back: a resume works from the run row and the item index.
import { latestWriter } from "./run-state";
import { saveRunProgress } from "./run-tracking";

export interface CheckpointState {
  runId: string;
  mode: "full" | "update";
  startedAt: string;
  phases: {
    email: { total: number; processed: number; skipped: number; done: boolean };
    tasks: { total: number; processed: number; skipped: number; done: boolean };
    keep: { total: number; processed: number; skipped: number; done: boolean };
    github: { total: number; processed: number; skipped: number; done: boolean };
    synthesis: { done: boolean };
    dbSeed: { done: boolean };
  };
  openaiTokensIn: number;
  openaiTokensOut: number;
}

const store = latestWriter<CheckpointState>("progress", ({ user, runId }, state) => saveRunProgress(user, runId, state));

/** Best effort and a no-op without a bound run. Finishing the run clears the snapshot (`finalizeRun`). */
export function saveCheckpoint(state: CheckpointState): Promise<void> {
  return store(state);
}

export function makeInitialCheckpoint(runId: string, mode: "full" | "update"): CheckpointState {
  return {
    runId,
    mode,
    startedAt: new Date().toISOString(),
    phases: {
      email: { total: 0, processed: 0, skipped: 0, done: false },
      tasks: { total: 0, processed: 0, skipped: 0, done: false },
      keep: { total: 0, processed: 0, skipped: 0, done: false },
      github: { total: 0, processed: 0, skipped: 0, done: false },
      synthesis: { done: false },
      dbSeed: { done: false },
    },
    openaiTokensIn: 0,
    openaiTokensOut: 0,
  };
}
