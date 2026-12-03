// Central security checks shared by the real dev-only tenant endpoints.
import { resolveTenantSession, SessionValidationUnavailable, type ResolvedSession } from "#lib/server/session-resolution.js";
import { PROFILE_HEADER, profileMatchesVerifiedUser } from "#lib/offline/profile-transport.js";

const NO_STORE = "private, no-store";

/** The route gate already verified loopback and the canonical dev host; never use body/header as identity. */
export async function authorizeFixtureTenant(
  request: Request, rawCookie: string | undefined, origin: string, allowBootstrap = false,
): Promise<ResolvedSession | Response> {
  const rejected = (status: number, error: string) => Response.json({ error }, {
    status, headers: { "cache-control": NO_STORE },
  });
  if (request.method !== "GET" && request.headers.get("origin") !== origin) return rejected(403, "origin_not_allowed");
  let session: ResolvedSession | null;
  try { session = await resolveTenantSession(rawCookie); }
  catch (error) {
    if (!(error instanceof SessionValidationUnavailable)) throw error;
    return rejected(503, "session_unavailable");
  }
  if (!session) return rejected(401, "unauthorized");
  const bootstrapWithoutTag = allowBootstrap && request.method === "GET" && !request.headers.has(PROFILE_HEADER);
  if (!bootstrapWithoutTag && !profileMatchesVerifiedUser(request.headers, session.user)) return rejected(409, "profile_changed");
  return session;
}

/** Attach only the verified profile tag so stale clients cannot acknowledge someone else's response. */
export function tagFixtureTenantResponse(response: Response, session: ResolvedSession): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", NO_STORE);
  headers.set(PROFILE_HEADER, session.user);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
