import { netJson } from "#lib/offline/net.js";
import { poll } from "#lib/offline/poll.js";
import { sync } from "#lib/offline/sync.js";
import type { BriefingStatus } from "./awaiting.js";

/**
 * Asks the server how today's briefing is doing while `enabled` (no report on this device). The mirror
 * cannot say: it carries a run only together with the report it wrote. Polls
 * `GET /api/pipeline/status?date=` (online and visible only); once the report exists a forced sync brings
 * it into the mirror, which re-runs the page's load and so ends `enabled`. A failed run ends the polling:
 * nothing follows it before the next morning. Call during component init.
 */
export function usePipelinePoll(args: () => { date: string; enabled: boolean }) {
  let status = $state.raw<BriefingStatus | null>(null);

  // Derived, so a reload of the page's data that changes neither does not forget the last answer.
  const day = $derived.by(() => {
    const { date, enabled } = args();
    return enabled ? date : null;
  });

  $effect(() => {
    const date = day;
    status = null;
    if (!date) return;
    const stop = poll(async () => {
      status = await netJson<BriefingStatus>(`/api/pipeline/status?date=${date}`);
      if (status.hasReport) await sync({ force: true });
      else if (status.run?.status === "failed") stop();
    }, 10_000, { immediate: true });
    return stop;
  });

  return {
    /** Null until the first answer. */
    get status() {
      return status;
    },
  };
}
