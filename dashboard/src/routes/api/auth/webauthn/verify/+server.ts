import type { RequestHandler } from "./$types";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import {
  ipLocked,
  recordIpFailure,
  clearIpFailures,
  rpConfig,
  takeChallenge,
  resolveCredentialUser,
  findLoginCredential,
  advanceLoginCounter,
  issuePkv,
  PKV_COOKIE,
  setAuthCookie,
} from "#lib/server/auth.js";
import { readJson } from "#lib/server/form.js";

/**
 * Login step 2: the passkey assertion. The login page does not name an account: a discoverable
 * passkey answers, and its credential id finds the account (`resolveCredentialUser`). That account
 * is only a candidate until the assertion verifies against its own stored key. Success starts the
 * PIN step for that account - no session yet.
 */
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
  const user = typeof body.response.id === "string" ? await resolveCredentialUser(body.response.id, rpID) : null;
  const credential = user ? await findLoginCredential(user, body.response.id, rpID) : null;
  if (!user || !credential) {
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
  setAuthCookie(cookies, PKV_COOKIE, issuePkv(credential.credentialId, user), 300);
  return Response.json({ ok: true });
};
