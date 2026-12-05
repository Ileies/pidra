import type { RequestHandler } from "./$types";
import { generateRegistrationOptions } from "@simplewebauthn/server";
import { authManagerUser, listCredentials, passkeyIdentity, rpConfig, storeChallenge, randomToken } from "#lib/server/auth.js";

// Passkey registration step 1 (from /setup): returns WebAuthn options plus a `nonce` that keys the
// server-held challenge; `register/verify` redeems it once. Existing credentials are excluded, and the
// passkey is named after the account (its e-mail, with the account id as the user handle).
export const POST: RequestHandler = async ({ locals, cookies }) => {
  const user = authManagerUser({ locals, cookies });
  if (user instanceof Response) return user;

  const identity = await passkeyIdentity(user);
  if (!identity) return Response.json({ error: "unauthorized" }, { status: 401 });
  const { rpID, rpName } = rpConfig();
  const existing = await listCredentials(user, rpID);
  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    ...identity,
    attestationType: "none",
    excludeCredentials: existing.map((c) => ({ id: c.credentialId, transports: c.transports ?? undefined })),
    authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
  });
  const nonce = randomToken();
  storeChallenge(nonce, options.challenge);
  return Response.json({ options, nonce });
};
