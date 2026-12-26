// The morning's briefings of every account, the main part of the `pipeline` job (src/job.ts): two rounds under one watch
// over the model (`ai/model-watch.ts`), so that a model which stops answering costs the reports their wording and never
// a report. What one run does is `run.ts`.
import { waitForFlex, withModelWatch } from "../ai/model-watch";
import { synthesize } from "../ai/openai";
import { forEachAccountTwice, listJobAccounts } from "./account-loop";
import { runPipeline } from "./run";

/**
 * From this long after the start no model request is sent any more. The systemd unit ends the whole job after 3 hours
 * (nixos flake, `hosts/pronix/pidra.nix`), and what is left then takes minutes: the last request still waiting (at most
 * 15) and the reports written without a model.
 */
export const MODEL_LIMIT_MS = 135 * 60_000;

/** The smallest flex call there is, to learn whether anything is answered. Short, because a request sent during the silence may stay stuck when it is over. */
const askFlex = () => synthesize("Reply with the word ok.", "Are you there?", { maxOutputTokens: 64, reasoningEffort: "low", timeoutMs: 4 * 60_000 });

/**
 * A run stores the mail it read and the news it found, so the second try of a failed one reuses them and mostly repeats
 * the writing; the reader hears about a failure only when that fails too. When the model had stopped answering, the
 * second round waits for it a while and is then written with or without it. Throws when an account got no briefing.
 */
export async function writeBriefings(date: string): Promise<void> {
  const accounts = await listJobAccounts();
  const failed = await withModelWatch(MODEL_LIMIT_MS, () => forEachAccountTwice(
    "pipeline", accounts, (user, lastTry) => runPipeline(user, date, { willRetry: !lastTry }), () => waitForFlex(askFlex)));
  if (failed.length > 0) throw new Error(`pipeline failed twice for ${failed.length} of ${accounts.length} accounts`);
}
