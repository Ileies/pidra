// What the morning's briefings remember about the model while they run: a tier that has stopped answering is not asked
// again, and from the deadline on none is. Each silent call costs up to half an hour and all accounts share one time
// limit (`pipeline/briefings.ts`), so waiting anew in every call would leave the last briefings unwritten. Outside
// `withModelWatch` (the bridge, the other jobs) every function here does nothing.
import { AsyncLocalStorage } from "node:async_hooks";
import { retry } from "../util/retry";
import { ModelTimeout } from "./model-timeout";

export type Tier = "flex" | "default";

/**
 * A tier counts as silent once this long has passed without an answer to anything it was asked. On flex longer than one
 * request may take, because a single stuck request there does happen on a day when everything else is answered.
 */
export const SILENT_AFTER_MS: Record<Tier, number> = { flex: 20 * 60_000, default: 5 * 60_000 };
/** How long `waitForFlex` gives it to come back. */
export const RECOVERY_WAIT_MS = 30 * 60_000;
const RECOVERY_PAUSE_MS = 60_000;

/** Nothing was sent. A `ModelTimeout`, so that a step ends at once and a call that may use the standard tier goes there. */
export class ModelSilent extends ModelTimeout {
  constructor(why: string) {
    super(undefined);
    this.name = "ModelSilent";
    this.message = why;
  }
}

interface TierState {
  lastAnswer: number;
  /** When the first call began that has gone unanswered since the last answer. */
  unansweredSince: number | null;
  silent: boolean;
}

interface Watch extends Record<Tier, TierState> { deadline: number }

const store = new AsyncLocalStorage<Watch>();
const fresh = (): TierState => ({ lastAnswer: 0, unansweredSince: null, silent: false });

/** Runs `work` under one watch. `limitMs` from now on no model request is started any more, so that what is left can still be written without one. */
export function withModelWatch<T>(limitMs: number, work: () => Promise<T>): Promise<T> {
  return store.run({ flex: fresh(), default: fresh(), deadline: Date.now() + limitMs }, work);
}

/** Before every request: throws `ModelSilent` instead of letting it wait for nothing. */
export function assertAnswering(tier: Tier): void {
  const watch = store.getStore();
  if (!watch) return;
  if (Date.now() >= watch.deadline) throw new ModelSilent("There is no time left to wait for the model, so it was not asked");
  if (watch[tier].silent) throw new ModelSilent("The model has stopped answering, so it was not asked again");
}

export function noteAnswer(tier: Tier): void {
  const watch = store.getStore();
  if (watch) watch[tier] = { ...fresh(), lastAnswer: Date.now() };
}

/** A call that began at `startedAt` got no answer from any of its tries. It proves nothing when another call was answered meanwhile. */
export function noteUnanswered(tier: Tier, startedAt: number): void {
  const state = store.getStore()?.[tier];
  if (!state || state.silent || state.lastAnswer > startedAt) return;
  state.unansweredSince = Math.min(state.unansweredSince ?? startedAt, startedAt);
  if (Date.now() - state.unansweredSince < SILENT_AFTER_MS[tier]) return;
  state.silent = true;
  console.warn(`[OpenAI] The ${tier} tier has stopped answering and is not asked again for now`);
}

export const flexIsSilent = (): boolean => store.getStore()?.flex.silent ?? false;

/** Flex left the last thing it was asked unanswered, which may be the start of a silence or a single failure: worth a second round, not yet another tier. */
export const flexLeftUnanswered = (): boolean => (store.getStore()?.flex.unansweredSince ?? null) !== null;

/**
 * Between two rounds of work: when flex had left something unanswered, sends `ask` (one flex call) until it is answered or
 * `RECOVERY_WAIT_MS`, or the watch's deadline, has passed. Without an answer flex counts as silent from then on, also when
 * it refused quickly and `SILENT_AFTER_MS` had not passed yet. Never throws. The standard tier starts afresh either way.
 */
export async function waitForFlex(ask: () => Promise<unknown>): Promise<void> {
  const watch = store.getStore();
  if (!watch || !flexLeftUnanswered()) return;
  console.log("[OpenAI] Waiting for the flex tier to answer again");
  watch.default = fresh();
  const until = Math.min(Date.now() + RECOVERY_WAIT_MS, watch.deadline);
  // Only `ask` being left unanswered counts here; any other error is an answer, and nothing to wait for.
  await retry(() => { watch.flex = fresh(); return ask(); }, {
    attempts: Infinity, delay: () => RECOVERY_PAUSE_MS, shouldRetry: () => flexLeftUnanswered() && Date.now() + RECOVERY_PAUSE_MS < until,
  }).catch(() => {});
  watch.flex.silent = flexLeftUnanswered();
  console.log(watch.flex.silent ? "[OpenAI] The flex tier still does not answer" : "[OpenAI] The flex tier answers again");
}
