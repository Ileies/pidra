// Redeeming a one-time invite or recovery code: the invitee proves the code, registers a passkey and
// chooses a PIN, and is signed in. The code names its account (`<account id>.<secret>`), so no
// lookup by e-mail exists on this unauthenticated path. Operator side: `scripts/accounts.ts`.
import type { RequestEvent } from "@sveltejs/kit";
import { generateRegistrationOptions, verifyRegistrationResponse, type RegistrationResponseJSON } from "@simplewebauthn/server";
import { createHash, timingSafeEqual } from "node:crypto";
import type { AccessKind } from "$pipeline/auth/tenant-beta-access";
import type { TenantId } from "$pipeline/db/tenant-id";
import { accessGrants } from "./pipelineAuth.js";
import {
  SESSION_COOKIE, SESSION_UI_COOKIE, clearIpFailures, ipLocked, passkeyIdentity, recordIpFailure, rpConfig, setAuthCookie,
} from "./auth.js";
import { readJson } from "./form.js";
import { randomToken, SESSION_TTL_MS } from "./session-token.js";

type Call = Pick<RequestEvent, "request" | "cookies" | "getClientAddress">;
interface Pending { challenge: string; kind: AccessKind; user: TenantId; digest: Buffer; deadline: number }

const PENDING_TTL_MS = 5 * 60_000;
const MAX_PENDING = 256;
const pending = new Map<string, Pending>();
const privateHeaders = { "cache-control": "private, no-store" };

const reply = (data: object, status = 200) => Response.json(data, { headers: privateHeaders, status });
/** One answer for a wrong, used, expired or malformed code, so the response says nothing about which. */
const denied = () => reply({ error: "This link is not valid any more. Ask for a new one." }, 400);
const digestOf = (code: string) => createHash("sha256").update(code).digest();
const codeOf = (value: unknown) => (typeof value === "string" && value.length === 80 ? value : null);

/** Step 1: check the code, answer with registration options for the code's own account and which kind of code it is. */
export async function beginJoin({ request, getClientAddress }: Call): Promise<Response> {
  const ip = getClientAddress();
  if (ipLocked(ip)) return reply({ error: "Too many attempts. Try again later." }, 429);
  const body = await readJson<{ code?: unknown }>(request);
  const code = codeOf(body.code);
  const found = code ? await (await accessGrants()).probeAccessGrantKind(code) : null;
  const identity = found ? await passkeyIdentity(found.user) : null;
  if (!code || !found || !identity) { recordIpFailure(ip); return denied(); }

  const now = Date.now();
  for (const [nonce, value] of pending) if (value.deadline <= now) pending.delete(nonce);
  if (pending.size >= MAX_PENDING) return reply({ error: "Busy. Try again in a minute." }, 503);
  const { rpID, rpName } = rpConfig();
  const options = await generateRegistrationOptions({
    rpName, rpID, ...identity, attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
  });
  const nonce = randomToken();
  pending.set(nonce, { challenge: options.challenge, kind: found.kind, user: found.user, digest: digestOf(code), deadline: now + PENDING_TTL_MS });
  return reply({ options, nonce, kind: found.kind });
}

/**
 * Step 2: verify the new passkey, consume the code and store passkey and PIN in one transaction (a
 * recovery also drops the old passkeys and every session), then sign the invitee in. The challenge
 * is single use: a failed attempt needs a fresh step 1.
 */
export async function finishJoin({ request, cookies, getClientAddress }: Call): Promise<Response> {
  const ip = getClientAddress();
  if (ipLocked(ip)) return reply({ error: "Too many attempts. Try again later." }, 429);
  const body = await readJson<{ code?: unknown; nonce?: unknown; response?: unknown; pin?: unknown }>(request);
  const code = codeOf(body.code);
  const attempt = typeof body.nonce === "string" ? pending.get(body.nonce) : undefined;
  if (typeof body.nonce === "string") pending.delete(body.nonce);
  const pin = typeof body.pin === "string" ? body.pin : "";
  if (!code || !attempt || attempt.deadline <= Date.now() || !body.response
    || !timingSafeEqual(attempt.digest, digestOf(code))) { recordIpFailure(ip); return denied(); }
  if (!/^\d{6,10}$/.test(pin)) return reply({ error: "The PIN must be 6 to 10 digits." }, 400);

  const { rpID, origin } = rpConfig();
  const verified = await verifyRegistrationResponse({
    response: body.response as RegistrationResponseJSON, expectedOrigin: origin, expectedRPID: rpID, expectedChallenge: attempt.challenge,
  }).catch(() => null);
  if (!verified?.verified) { recordIpFailure(ip); return denied(); }

  const { credential } = verified.registrationInfo;
  const completed = await (await accessGrants()).completeAccessGrant(code, attempt.kind, attempt.user, {
    credentialId: credential.id, rpId: rpID, publicKey: Buffer.from(credential.publicKey).toString("base64url"),
    counter: credential.counter, transports: credential.transports,
  }, await Bun.password.hash(pin, { algorithm: "argon2id" })).catch(() => false);
  if (!completed) { recordIpFailure(ip); return denied(); }

  clearIpFailures(ip);
  const token = await (await accessGrants()).createSessionAfterPasskey(
    attempt.user, credential.id, rpID, request.headers.get("user-agent"), new Date(Date.now() + SESSION_TTL_MS),
  );
  // The passkey and PIN are saved; if the session could not be minted the invitee just signs in normally.
  if (!token) return reply({ ok: true, signedIn: false });
  const maxAge = SESSION_TTL_MS / 1000;
  setAuthCookie(cookies, SESSION_COOKIE, token, maxAge);
  setAuthCookie(cookies, SESSION_UI_COOKIE, "1", maxAge, false);
  return reply({ ok: true, signedIn: true });
}
