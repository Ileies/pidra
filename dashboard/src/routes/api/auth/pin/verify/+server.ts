import type { RequestHandler } from "./$types";
import { accessGrants } from "#lib/server/pipelineAuth.js";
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
  rpConfig,
  PKV_COOKIE,
  SESSION_COOKIE,
  SESSION_UI_COOKIE,
  setAuthCookie,
} from "#lib/server/auth.js";
import { readJson } from "#lib/server/form.js";
import { SESSION_TTL_MS } from "#lib/server/session-token.js";

/** Login step 3: the PIN of the account whose passkey just verified, only reachable with a still-live passkey-verified cookie. */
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
    // The account is the one the passkey step verified, never anything this request says.
    const { user } = entry;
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
    // Rechecks the passkey under the account lock: a recovery that revoked it meanwhile mints nothing.
    const token = await (await accessGrants()).createSessionAfterPasskey(
      user, entry.credentialId, rpConfig().rpID, request.headers.get("user-agent"), new Date(Date.now() + SESSION_TTL_MS),
    );
    if (!token) return expired();
    const maxAge = SESSION_TTL_MS / 1000;
    setAuthCookie(cookies, SESSION_COOKIE, token, maxAge);
    setAuthCookie(cookies, SESSION_UI_COOKIE, "1", maxAge, false);
    return Response.json({ ok: true });
  } finally {
    releasePinCheck(nonce);
  }
};
