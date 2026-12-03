// Device-only queue draining. The just-in-time send is injected, never a legacy endpoint fallback.
import type { Intent } from "./intents.js";
import type { ActiveProfile, OfflineProfileStore } from "./profile-db.js";
import { profileMatchesVerifiedUser, profileRequestHeaders } from "./profile-transport.js";

type Sender = (intent: Intent, headers: Headers) => Promise<Response>;

/**
 * The caller must pass a tenant endpoint that checks these headers against a verified session before
 * applying the write, and echoes the verified owner on success or a permanent rejection.
 */
export async function drainActiveProfile(store: OfflineProfileStore, selected: ActiveProfile, send: Sender) {
  const drain = async () => {
    let count = 0;
    const initial = await store.resume();
    if (initial?.user !== selected.user || initial.epoch !== selected.epoch) return { count, complete: false };
    for (const intent of await store.pending<Intent>(selected)) {
      const current = await store.resume();
      if (current?.user !== selected.user || current.epoch !== selected.epoch) return { count, complete: false };
      let reply: Response;
      try { reply = await send(intent, profileRequestHeaders(selected)); }
      catch { return { count, complete: false }; }
      // A stale tab's cookie may already point at the other account. Never drop or rebind its draft.
      if (!reply.headers.has("x-pidra")) return { count, complete: false };
      if (reply.status === 401) {
        await store.unbind(selected);
        return { count, complete: false };
      }
      if (!profileMatchesVerifiedUser(reply.headers, selected.user)) return { count, complete: false };
      if (reply.ok) {
        if (!(await store.settle(selected, intent, "sent"))) return { count, complete: false };
        count++;
      } else if ([400, 404, 410, 422].includes(reply.status)) {
        if (!(await store.settle(selected, intent, "failed"))) return { count, complete: false };
      } else {
        return { count, complete: false };
      }
    }
    return { count, complete: true };
  };
  return globalThis.navigator?.locks?.request("pidra-profile-outbox", drain) ?? drain();
}
