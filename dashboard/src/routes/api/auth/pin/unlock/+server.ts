import type { RequestHandler } from "./$types";
import {
  SESSION_COOKIE,
  SESSION_UI_COOKIE,
  claimPinCheck,
  clearIpFailures,
  clearUnlockFailures,
  ipLocked,
  recordIpFailure,
  recordUnlockFailure,
  releasePinCheck,
  revokeSessionByToken,
  verifyPin,
} from "#lib/server/auth.js";
import { readJson } from "#lib/server/form.js";

/**
 * App lock: checks the PIN of the signed-in account again (`$lib/appLock.svelte.ts`). `/api/auth/`
 * is on the hook's public list, so the session is checked here. Five wrong PINs on one session
 * revoke it (`signedOut: true`): a lock screen must not be a free PIN oracle for whoever holds the device.
 */
export const POST: RequestHandler = async ({ request, cookies, locals, getClientAddress }) => {
  const session = locals.session;
  if (!session) return Response.json({ error: "Not signed in.", signedOut: true }, { status: 401 });
  const ip = getClientAddress();
  if (ipLocked(ip)) return Response.json({ error: "Too many attempts. Try again later." }, { status: 429 });

  const key = `unlock:${session.id}`;
  if (!claimPinCheck(key)) return Response.json({ error: "Try again in a moment." }, { status: 429 });
  try {
    const body = await readJson<{ pin: unknown }>(request);
    if (await verifyPin(session.user, typeof body.pin === "string" ? body.pin : "")) {
      clearUnlockFailures(session.id);
      clearIpFailures(ip);
      return Response.json({ ok: true });
    }
    recordIpFailure(ip);
    if (recordUnlockFailure(session.id)) {
      const token = cookies.get(SESSION_COOKIE);
      if (token) await revokeSessionByToken(session.user, token);
      cookies.delete(SESSION_COOKIE, { path: "/" });
      cookies.delete(SESSION_UI_COOKIE, { path: "/" });
      return Response.json({ error: "Too many wrong PINs. You were signed out.", signedOut: true }, { status: 401 });
    }
    return Response.json({ error: "Incorrect PIN." }, { status: 401 });
  } finally {
    releasePinCheck(key);
  }
};
