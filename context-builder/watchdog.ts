import { saveCheckpoint, type CheckpointState } from "./checkpoint";
import { markRunFailed } from "./run-tracking";
import type { TenantId } from "../src/db/tenant-id";

// Self-exit cleanly on runaway memory instead of waiting for the OS OOM-killer, which reaps
// the whole cgroup (took the launching terminal down with it - see incident 2026-09-15).
// On trip it marks the DB run failed, so the next plain invocation starts fresh rather than resuming.
const MAX_RSS_MB = Number(process.env.CONTEXT_BUILDER_MAX_RSS_MB ?? 4096);

let watchdogUser: TenantId | undefined;
let watchdogRunId: string | undefined;
let watchdogState: CheckpointState | undefined;

export function setWatchdogRunId(user: TenantId, id: string | undefined): void {
  watchdogUser = user;
  watchdogRunId = id;
}

export function setWatchdogState(state: CheckpointState): void {
  watchdogState = state;
}

export function startMemoryWatchdog(): Timer {
  return setInterval(() => {
    const rssMb = process.memoryUsage().rss / 1024 / 1024;
    if (rssMb < MAX_RSS_MB) return;
    console.error(`\n[watchdog] RSS ${rssMb.toFixed(0)}MB exceeded safety limit (${MAX_RSS_MB}MB) - aborting before the OS OOM-killer has to\n`);
    void (async () => {
      try {
        if (watchdogState) await saveCheckpoint(watchdogState);
        if (watchdogUser && watchdogRunId) await markRunFailed(watchdogUser, watchdogRunId);
      } finally {
        process.exit(1);
      }
    })();
  }, 5000);
}
