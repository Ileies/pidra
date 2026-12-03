import type { RequestHandler } from "./$types";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import {
  ipLocked,
  recordIpFailure,
  clearIpFailures,
  rpConfig,
  takeChallenge,
  findLoginCredential,
  advanceLoginCounter,
  issuePkv,
  PKV_COOKIE,
  setAuthCookie,
} from "#lib/server/auth.js";
import { readJson } from "#lib/server/form.js";
import { ownerUserId } from "$pipeline/db/owner";

/** Login step 2: the passkey assertion. Success only starts the PIN step - no session yet. */
export const POST: RequestHandler = async (event) => {
  const { request,cookies,getClientAddress,locals } = event;
  if (locals.fixtureTenantLogin) {
    const { fixtureVerifyPasskey } = await import("#lib/server/fixtureLogin.js");
    return fixtureVerifyPasskey(event,locals.fixtureTenantLogin,locals.fixtureBetaAccounts);
  }
  const ip = getClientAddress();
  if (ipLocked(ip)) return Response.json({ error: "Too many attempts. Try again later." }, { status: 429 });

  const body = await readJson<{ nonce: string; response: AuthenticationResponseJSON }>(request);
  const challenge = takeChallenge(body.nonce ?? "");
  if (!challenge || !body.response) return Response.json({ error: "Challenge expired. Try again." }, { status: 400 });

  const { rpID, origin } = rpConfig();
  // Single-owner phase: the passkey is looked up inside the owner's credentials only.
  const user = ownerUserId();
  const credential = await findLoginCredential(user, body.response.id, rpID);
  if (!credential) {
    recordIpFailure(ip);
    return Response.json({ error: "Unrecognised passkey." }, { status: 401 });
  }

  const verified = await verifyAuthenticationResponse({
    response: body.response,
    expectedChallenge: challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    credential: {
      id: credential.credentialId,
      publicKey: new Uint8Array(Buffer.from(credential.publicKey, "base64url")),
      counter: credential.counter,
      transports: credential.transports ?? undefined,
    },
  }).catch(() => null);

  if (!verified?.verified || !(await advanceLoginCounter(user, credential, rpID, verified.authenticationInfo.newCounter))) {
    recordIpFailure(ip);
    return Response.json({ error: "Passkey verification failed." }, { status: 401 });
  }

  clearIpFailures(ip);
  setAuthCookie(cookies, PKV_COOKIE, issuePkv(credential.id), 300);
  return Response.json({ ok: true });
};
