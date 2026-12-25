// The context_builder_runs row the running build reports to: `checkpoint.ts` writes its progress there and
// `errors.ts` its error log. Bound once by `runContextBuilder`; a process runs one build at a time, so a
// module variable is enough. Unbound (dry run, --seed-only) means nothing is persisted, only printed.
import type { TenantId } from "../src/db/tenant-id";

export interface RunRef {
  user: TenantId;
  runId: string;
}

let current: RunRef | null = null;

export function bindRun(run: RunRef | null): void {
  current = run;
}

export function boundRun(): RunRef | null {
  return current;
}

/**
 * A best-effort writer for one column of the bound row. Writes go out one at a time and only the newest
 * waiting value is sent, so a slow database can neither reorder snapshots nor pile them up. A failed write
 * is printed and dropped: losing a progress line must not cost the harvest.
 */
export function latestWriter<T>(label: string, write: (run: RunRef, value: T) => Promise<void>): (value: T) => Promise<void> {
  let waiting: { run: RunRef; value: T } | null = null;
  let draining: Promise<void> | null = null;

  async function drain(): Promise<void> {
    while (waiting) {
      const { run, value } = waiting;
      waiting = null;
      try {
        await write(run, value);
      } catch {
        // Without the driver's message: it can quote the row's parameters.
        console.warn(`[context-builder] could not store the run's ${label}`);
      }
    }
    draining = null;
  }

  return (value) => {
    const run = boundRun();
    if (!run) return Promise.resolve();
    waiting = { run, value };
    return (draining ??= drain());
  };
}
