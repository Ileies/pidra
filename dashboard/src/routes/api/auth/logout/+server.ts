import type { RequestHandler } from "./$types";
import { revokeSessionByToken, SESSION_COOKIE, SESSION_UI_COOKIE } from "#lib/server/auth.js";

// Revokes the server-side session and clears both cookies (the httpOnly session and the UI hint cookie).
export const POST: RequestHandler = async ({ cookies, locals }) => {
  const token = cookies.get(SESSION_COOKIE);
  // No live session means the cookie names nothing to revoke.
  const user = (locals.session ?? locals.fixtureTenantSession)?.user;
  if (token && user) await revokeSessionByToken(user, token);
  cookies.delete(SESSION_COOKIE, { path: "/" });
  cookies.delete(SESSION_UI_COOKIE, { path: "/" });
  return Response.json({ ok: true });
};
