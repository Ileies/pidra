// Real status for a report that has not reached the account's local mirror. This never starts
// a job or invokes the singleton mirror's synchronisation path.
import { poll } from "#lib/offline/poll.js";
import { onReachability } from "#lib/offline/net.js";
import { profileRequest, refreshLocalProfileMirror } from "#lib/offline/profile-runtime.js";
import type { BriefingStatus } from "./awaiting.js";

export function useProfilePipelineStatus(day: () => string | null) {
  let result = $state<BriefingStatus | null>(null);
  $effect(() => {
    const date = day();
    result = null;
    if (!date) return;

    const request = new AbortController();
    const stop = poll(async () => {
      const reply = await profileRequest(`/api/pipeline/status?date=${encodeURIComponent(date)}`, { signal: request.signal });
      if (!reply.ok || request.signal.aborted) return;
      const body = await reply.json() as BriefingStatus;
      if (request.signal.aborted) return;
      result = body;
      if (body.hasReport) {
        stop();
        refreshLocalProfileMirror();
      } else if (!body.run || body.run.status === "failed") stop();
    }, 5000, { immediate: true });
    const forgetStaleStatus = onReachability((reachability) => {
      if (reachability === "offline") result = null;
    });
    return () => {
      request.abort();
      stop();
      forgetStaleStatus();
    };
  });
  return { get status() { return result; } };
}
