// The current run's error records, kept in context_builder_runs.error_log (read by the dashboard's Context
// Builder page) and mirrored in memory. Before a run is bound, or on a dry run, they are only printed.
import { errMessage, stripControlChars } from "../src/util/text";
import { latestWriter, type RunRef } from "./run-state";
import { loadRunErrors, saveRunErrors } from "./run-tracking";

export interface ErrorEntry {
  source: string;
  itemId?: string;
  error: string;
  ts: string;
}

let errorCache: ErrorEntry[] = [];

const store = latestWriter<ErrorEntry[]>("error log", ({ user, runId }, entries) => saveRunErrors(user, runId, entries));

/** Must run once at startup (run.ts): a resumed run keeps the errors it already recorded, any other starts empty. */
export async function loadErrors(run: RunRef | null): Promise<ErrorEntry[]> {
  errorCache = run ? await loadRunErrors(run.user, run.runId) : [];
  return errorCache;
}

/** Never throws: the callers are catch blocks that must go on. */
export async function logError(source: string, error: unknown, itemId?: string): Promise<void> {
  const entry: ErrorEntry = {
    source,
    itemId,
    // A NUL byte in the text would make Postgres refuse the whole log.
    error: stripControlChars(errMessage(error)),
    ts: new Date().toISOString(),
  };
  errorCache.push(entry);
  console.error(`[${source}${itemId ? `:${itemId}` : ""}] Error: ${entry.error}`);
  await store([...errorCache]);
}

export function getErrors(): ErrorEntry[] {
  return errorCache;
}
