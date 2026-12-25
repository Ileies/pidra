/**
 * One-shot job runner: runs exactly one scheduled job for every active account, then exits.
 *
 * Scheduling lives in NixOS systemd timers (hosts/pronix/pidra.nix in the nixos
 * flake), not in this process - so each run gets a fresh process, its
 * own journal entry, and a real exit code. A non-zero exit marks the systemd
 * unit failed, which is what makes a missed run visible.
 *
 *   bun run src/job.ts pipeline              (always today: a briefing is never written for another day)
 *   bun run src/job.ts feedback [YYYY-MM-DD]
 *   bun run src/job.ts source-scoring
 *   bun run src/job.ts meta-run
 *   bun run src/job.ts prune
 *   bun run src/job.ts context-builder
 *   bun run src/job.ts context-seed      (no timer: `pipeline` starts it after the briefings)
 *
 * Every job loops over the active accounts (`listJobAccounts`), owner first, one after another. An
 * account that fails is logged and the rest still run; the job then exits non-zero. A briefing that failed is
 * tried once more after the others. No job runs under an account's daily allowance (`src/usage/account-budget.ts`).
 */

import { isOwnerAccount } from "./db/owner";
import type { TenantId } from "./db/tenant-id";
import { utcDay } from "./util/time";
import { runPipeline } from "./pipeline/run";
import { runImplicitFeedback } from "./pipeline/implicit-feedback";
import { runWeeklySourceScoring } from "./pipeline/weekly-source-scoring";
import { runWeeklyMetaRun } from "./pipeline/weekly-meta-run";
import { forEachAccount, forEachAccountTwice, hasEmailAccount, listJobAccounts } from "./pipeline/account-loop";
import { pruneDeletedNotes } from "./notes/store";
import { runContextBuilder } from "../context-builder/run";
import { hasCompletedRun } from "../context-builder/run-tracking";

const today = () => utcDay();

type AccountWork = (user: TenantId, date: string) => Promise<unknown>;
type AccountPicker = () => Promise<TenantId[]>;

/** The job body for every account `pick` returns; a failure anywhere fails the job after the others have run. */
function perAccount(name: string, work: AccountWork, pick: AccountPicker = listJobAccounts): (date: string) => Promise<void> {
  return async (date) => {
    const accounts = await pick();
    const result = await forEachAccount(name, accounts, (user) => work(user, date));
    if (result.failed.length > 0) throw new Error(`${name} failed for ${result.failed.length} of ${accounts.length} accounts`);
  };
}

/**
 * The morning's briefings. A run stores the mail it read and the news it found, so the second try of a failed one
 * reuses them and mostly repeats the writing; the reader hears about a failure only when that fails too.
 */
async function briefings(date: string): Promise<void> {
  const accounts = await listJobAccounts();
  const failed = await forEachAccountTwice("pipeline", accounts, (user, lastTry) => runPipeline(user, date, { willRetry: !lastTry }));
  if (failed.length > 0) throw new Error(`pipeline failed twice for ${failed.length} of ${accounts.length} accounts`);
}

/** A harvest reads a mailbox, so only the owner (Keep, Tasks, GitHub too) and accounts with a stored mailbox have one. */
const harvestable = async (): Promise<TenantId[]> => {
  const accounts = await listJobAccounts();
  const flags = await Promise.all(accounts.map(async (user) => isOwnerAccount(user) || await hasEmailAccount(user)));
  return accounts.filter((_, i) => flags[i]);
};

/** Accounts that can be harvested and have no finished harvest yet: new readers whose context is empty. */
const needingFirstHarvest = async (): Promise<TenantId[]> => {
  const accounts = await harvestable();
  const done = await Promise.all(accounts.map((user) => hasCompletedRun(user)));
  return accounts.filter((_, i) => !done[i]);
};

// Monthly re-harvest, always as an update where one exists: the index and the previous document are
// what make it a delta rather than a rebuild of three years of mail. `forceUpdate` rather than
// letting detectMode decide, so that a run left wedged by the previous month is retired instead of
// resumed - its checkpoint describes a mailbox state a month stale. An account with no finished
// harvest gets the full build instead (nothing to delta against).
const harvest: AccountWork = async (user) =>
  runContextBuilder(user, (await hasCompletedRun(user)) ? { forceUpdate: true } : { forceFull: true });

/**
 * A new reader's first harvest is not waited for until the 1st of the month: once the morning's
 * briefings are written, a second process builds the context of every account that has none. A
 * child process, because the harvest installs a memory watchdog meant for a process of its own.
 * It never fails the briefing job.
 */
async function seedContexts(): Promise<void> {
  try {
    if ((await needingFirstHarvest()).length === 0) return;
    console.log("[job] pipeline: starting first context builds for accounts without one");
    const child = Bun.spawn([process.execPath, process.argv[1]!, "context-seed"], { stdout: "inherit", stderr: "inherit", env: process.env });
    const code = await child.exited;
    if (code !== 0) console.error(`[job] pipeline: the first context builds exited with code ${code}`);
  } catch (err) {
    console.error("[job] pipeline: could not start the first context builds:", err instanceof Error ? err.message : "unknown error");
  }
}

// Job names are the argument of the systemd units; renaming one means changing the nixos flake too.
// `date` is passed to every job but only `pipeline` and `feedback` use it, and only `feedback` takes one as an argument.
const JOBS: Record<string, (date: string) => Promise<unknown>> = {
  "pipeline": async (date) => {
    await briefings(date);
    await seedContexts();
  },
  "feedback": perAccount("feedback", (user, date) => runImplicitFeedback(user, date)),
  "source-scoring": perAccount("source-scoring", (user) => runWeeklySourceScoring(user)),
  "meta-run": perAccount("meta-run", (user) => runWeeklyMetaRun(user)),
  "prune": perAccount("prune", (user) => pruneDeletedNotes(user)),
  "context-builder": perAccount("context-builder", harvest, harvestable),
  "context-seed": perAccount("context-seed", harvest, needingFirstHarvest),
};

const [name, dateArg] = process.argv.slice(2);

if (!name || !(name in JOBS)) {
  console.error(`Usage: job <${Object.keys(JOBS).join("|")}> (feedback also takes a YYYY-MM-DD; src/job.ts, or job.js in the app root on pronix)`);
  process.exit(2);
}

// A briefing is about the morning it is written on: its mail, calendar and news cannot be had for another day.
if (name === "pipeline" && dateArg !== undefined) {
  console.error("The pipeline takes no date: it always writes today's briefing.");
  process.exit(2);
}

const date = dateArg ?? today();
const started = Date.now();
console.log(`[job] ${name} starting (date=${date})`);

try {
  await JOBS[name]!(date);
  console.log(`[job] ${name} completed in ${Math.round((Date.now() - started) / 1000)}s`);
  process.exit(0);
} catch (err) {
  console.error(`[job] ${name} failed after ${Math.round((Date.now() - started) / 1000)}s:`, err);
  process.exit(1);
}
