// Staged authenticated entry points; the legacy SvelteKit hook and route are not switched.
import { resolveTenantSession, SessionValidationUnavailable } from "#lib/server/session-resolution.js";
import { tenantSnapshotResponse } from "./tenantSnapshot.js";

const HEADERS = { "cache-control": "private, no-store", "x-pidra": "1" };

/** A genuine temporary DB failure must not look like revocation and clear a valid device copy. */
function unavailable(err: unknown): Response {
  if (!(err instanceof SessionValidationUnavailable)) throw err;
  return Response.json({ error: "session_unavailable" }, { status: 503, headers: HEADERS });
}

/** Bootstrap the browser's account/expiry lease only from the verified HttpOnly cookie. */
export async function tenantOfflineProfile(rawCookie: string | undefined): Promise<Response> {
  try {
    const session = await resolveTenantSession(rawCookie);
    if (!session) return Response.json({ error: "unauthorized" }, { status: 401, headers: HEADERS });
    return Response.json(session, { headers: HEADERS });
  } catch (error) { return unavailable(error); }
}

export async function tenantOfflineSnapshot(request: Request, rawCookie: string | undefined): Promise<Response> {
  try {
    const session = await resolveTenantSession(rawCookie);
    return tenantSnapshotResponse(request, session?.user ?? null);
  } catch (error) { return unavailable(error); }
}
