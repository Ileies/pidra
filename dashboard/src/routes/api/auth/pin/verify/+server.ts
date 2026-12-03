import type { RequestHandler } from "./$types";
import {
  ipLocked,
  recordIpFailure,
  clearIpFailures,
  checkPkv,
  recordPkvAttempt,
  consumePkv,
  claimPinCheck,
  releasePinCheck,
  verifyPin,
  createSession,
  PKV_COOKIE,
  SESSION_COOKIE,
  SESSION_UI_COOKIE,
  setAuthCookie,
} from "#lib/server/auth.js";
import { readJson } from "#lib/server/form.js";
import { ownerUserId } from "$pipeline/db/owner";

/** Login step 3: the PIN, only reachable with a still-live passkey-verified cookie. */
export const POST: RequestHandler = async (event) => {
  const { request,cookies,getClientAddress,locals } = event;
  if (locals.fixtureTenantLogin) {
    const { fixtureVerifyPin } = await import("#lib/server/fixtureLogin.js");
    return fixtureVerifyPin(event,locals.fixtureTenantLogin,locals.fixtureBetaAccounts);
  }
  const ip = getClientAddress();
  if (ipLocked(ip)) return Response.json({ error: "Too many attempts. Try again later." }, { status: 429 });

  const nonce = cookies.get(PKV_COOKIE);
  const entry = checkPkv(nonce);
  const expired = () => Response.json({ error: "Passkey step expired. Start over." }, { status: 401 });
  if (!nonce || !entry || !claimPinCheck(nonce)) return expired();

  try {
    const body = await readJson<{ pin: unknown }>(request);
    // Single-owner phase: the passkey step that issued `nonce` can only have matched the owner.
    const user = ownerUserId();
    const ok = await verifyPin(user, typeof body.pin === "string" ? body.pin : "");
    if (checkPkv(nonce) !== entry) return expired();
    if (!ok) {
      recordPkvAttempt(nonce);
      recordIpFailure(ip);
      return Response.json({ error: "Incorrect PIN." }, { status: 401 });
    }

    consumePkv(nonce);
    clearIpFailures(ip);
    cookies.delete(PKV_COOKIE, { path: "/" });
    const token = await createSession(user, request.headers.get("user-agent"));
    const maxAge = 60 * 60 * 24 * 30;
    setAuthCookie(cookies, SESSION_COOKIE, token, maxAge);
    setAuthCookie(cookies, SESSION_UI_COOKIE, "1", maxAge, false);
    return Response.json({ ok: true });
  } finally {
    releasePinCheck(nonce);
  }
};
