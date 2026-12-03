// The account tag prevents a tab's stale request from using a different account's fresh cookie.
import type { ActiveProfile, OfflineProfileStore } from "./profile-db.js";
import { isMirrorStore, type MirrorStore } from "./db.js";
import type { Keyed } from "#lib/mirror/types.js";
import { requireTenantId, type TenantId } from "$pipeline/db/tenant-id";

export const PROFILE_HEADER = "x-pidra-offline-profile";

export function profileRequestHeaders(active: ActiveProfile): Headers {
  return new Headers({ [PROFILE_HEADER]: active.user });
}

/** Shared by both sides: the header must equal the account verified from the session cookie, which is never taken from the header. */
export function profileMatchesVerifiedUser(headers: Headers, expected: TenantId | null): boolean {
  return expected !== null && headers.get(PROFILE_HEADER) === expected;
}

/** Apply one full response after checking the sender and verifying it belongs to the active epoch. */
export async function acceptProfileSnapshot(
  store: OfflineProfileStore, active: ActiveProfile, response: Response,
): Promise<boolean> {
  if (!response.headers.has("x-pidra")) return false;
  if (response.status === 401) {
    await store.unbind(active);
    return false;
  }
  if (!response.ok || !profileMatchesVerifiedUser(response.headers, active.user)) return false;
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const rows: Partial<Record<MirrorStore, Keyed[]>> = {};
  for (const [key, values] of Object.entries(body)) {
    if (!isMirrorStore(key) || !Array.isArray(values) || values.some((row) => !row || typeof row.id !== "string" || !row.id)) {
      return false;
    }
    rows[key] = values;
  }
  return store.replaceRows(active, active.user, rows);
}

/**
 * Start a device lease only through the verified session response. A slow response or outage
 * cannot rebind the browser after a newer account change; a genuine 401 clears just the old lease.
 */
export async function refreshVerifiedProfile(store: OfflineProfileStore, request: () => Promise<Response>): Promise<ActiveProfile | null> {
  const { prior, fence } = await store.captureLease();
  const keepSame = async () => {
    const current = await store.resume();
    return prior && current?.user === prior.user && current.epoch === prior.epoch ? prior : null;
  };
  let reply: Response;
  try { reply = await request(); } catch { return keepSame(); }
  if (!reply.headers.has("x-pidra")) return keepSame();
  if (reply.status === 401) {
    if (prior) await store.unbind(prior);
    return null;
  }
  if (!reply.ok) return keepSame();
  try {
    const body = await reply.json() as { user?: unknown; expiresAt?: unknown };
    if (typeof body.expiresAt !== "number") return keepSame();
    const user = requireTenantId(body.user);
    const bound = await store.bind(fence, { user, expiresAt: body.expiresAt });
    if (bound) return bound;
    // Another tab of the same account bound first (two tabs restoring at once). Adopt its lease;
    // a different current account still means this response is stale.
    const current = await store.resume();
    return current?.user === user ? current : null;
  } catch { return keepSame(); }
}
