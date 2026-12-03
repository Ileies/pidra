// Invoked only by the explicit pre-auth loopback fixture boundary. The two already provisioned
// credentials live in a server-only map, never in challenge options or a browser-supplied account ID.
import type { RequestEvent } from "@sveltejs/kit";
import { verifyAuthenticationResponse, type AuthenticationResponseJSON } from "@simplewebauthn/server";
import { requireTenantId, type TenantId } from "$pipeline/db/tenant-id";
import {
  AuthError, PKV_COOKIE, SESSION_COOKIE, SESSION_UI_COOKIE, checkPkv, claimPinCheck, clearIpFailures, consumePkv,
  ipLocked, issuePkv, recordIpFailure, recordPkvAttempt, releasePinCheck, rpConfig, setAuthCookie, takeChallenge,
} from "./auth.js";
import { readJson } from "./form.js";
import { couldBeSessionToken, SESSION_TTL_MS } from "./session-token.js";
import {
  advanceTenantLoginCounter, createTenantSession, findTenantLoginCredential, verifyTenantPin,
} from "./tenantAuth.js";

type LoginEvent = Pick<RequestEvent, "request" | "cookies" | "getClientAddress">;
type CredentialScope = ReadonlyMap<string, TenantId>;

const PKV_TAG = "fixture-login:";
const pkvMaxAge = 300;
const noStore = { "cache-control": "private, no-store" };

function credentialKey(value: string): boolean {
  return value.length <= 1364 && /^[A-Za-z0-9_-]{2,}$/.test(value)
    && Buffer.from(value, "base64url").toString("base64url") === value;
}

export function fixtureCredentialScope(): Map<string, TenantId> | null {
  const source = process.env.PIDRA_TENANT_LOGIN_CREDENTIALS;
  if (!source || source.length > 3000) return null;
  try {
    const decoded: unknown = JSON.parse(source);
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return null;
    const pairs = Object.entries(decoded);
    if (pairs.length !== 2 || !pairs.every(([id]) => credentialKey(id))) return null;
    const scope = new Map(pairs.map(([id, value]) => [id, requireTenantId(value)]));
    return new Set(scope.values()).size === 2 ? scope : null;
  } catch { return null; }
}

const error = (status: number, message: string) => Response.json({ error: message }, { status, headers: noStore });
const ok = () => Response.json({ ok: true }, { headers: noStore });
const pinExpired = () => error(401, "Passkey step expired. Start over.");
const unavailable = () => error(503, "Login unavailable. Try again.");
const lockedOut = () => error(429, "Too many attempts. Try again later.");

function invalidPasskey(ip: string) {
  recordIpFailure(ip);
  return error(401, "Passkey verification failed.");
}

// A resident authenticator suggests a candidate, not an authenticated user. The exact
// owned credential and cryptographic assertion below still have to match that candidate.
function fromResidentHandle(handle:unknown, allowed?:ReadonlySet<TenantId>): TenantId|undefined {
  if (!allowed || typeof handle !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(handle)) return;
  const bytes = Buffer.from(handle,"base64url");
  if (bytes.length !== 16 || bytes.toString("base64url") !== handle) return;
  const hex = bytes.toString("hex");
  try {
    const user = requireTenantId(hex.replace(/^(........)(....)(....)(....)(............)$/,"$1-$2-$3-$4-$5"));
    return allowed.has(user) ? user : undefined;
  } catch { return; }
}

/** Success issues only the existing PIN-step cookie, never a session. Origin is gated by the hook. */
export async function fixtureVerifyPasskey({ request, cookies, getClientAddress }: LoginEvent, scope: CredentialScope, beta?:ReadonlySet<TenantId>): Promise<Response> {
  const ip = getClientAddress();
  if (ipLocked(ip)) return lockedOut();
  const body = await readJson<{ nonce: unknown; response: AuthenticationResponseJSON }>(request);
  const challenge = couldBeSessionToken(body.nonce) ? takeChallenge(body.nonce) : null;
  if (!challenge || !body.response) return error(400, "Challenge expired. Try again.");
  const candidate = body.response.id;
  if (typeof candidate !== "string") return invalidPasskey(ip);
  const user = scope.get(candidate) ?? fromResidentHandle(body.response.response?.userHandle,beta);
  if (!user || (beta && !beta.has(user))) return invalidPasskey(ip);

  try {
    const { rpID, origin } = rpConfig();
    const credential = await findTenantLoginCredential(user, candidate, rpID);
    if (!credential) return invalidPasskey(ip);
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

    if (!verified?.verified || !(await advanceTenantLoginCounter(user, credential, rpID, verified.authenticationInfo.newCounter))) {
      return invalidPasskey(ip);
    }
    clearIpFailures(ip);
    setAuthCookie(cookies, PKV_COOKIE, issuePkv(PKV_TAG + candidate + ":" + user), pkvMaxAge);
    return ok();
  } catch {
    // Neither database/authenticator errors nor fixture pointers are safe response details.
    return unavailable();
  }
}

function ownerForPending(
  key:string, scope:CredentialScope, beta?:ReadonlySet<TenantId>,
): {user:TenantId;credential:string}|undefined {
  if (!key.startsWith(PKV_TAG)) return undefined;
  const [credential, owner, ...extra] = key.slice(PKV_TAG.length).split(":");
  if (extra.length || !credential || !owner) return undefined;
  const user = requireTenantId(owner);
  return (beta ? beta.has(user) : scope.get(credential) === user) ? {user,credential} : undefined;
}

export async function fixtureVerifyPin({ request, cookies, getClientAddress }: LoginEvent, scope: CredentialScope, beta?:ReadonlySet<TenantId>): Promise<Response> {
  const ip = getClientAddress();
  if (ipLocked(ip)) return lockedOut();
  const nonce = cookies.get(PKV_COOKIE);
  const entry = checkPkv(nonce);
  const identity = entry && ownerForPending(entry.credentialId,scope,beta);
  if (!nonce || !entry || !identity || !claimPinCheck(nonce)) return pinExpired();
  const {user,credential} = identity;

  try {
    const body = await readJson<{ pin: unknown }>(request);
    const correct = await verifyTenantPin(user, typeof body.pin === "string" ? body.pin : "");
    if (checkPkv(nonce) !== entry) return pinExpired();
    if (!correct) {
      recordPkvAttempt(nonce);
      recordIpFailure(ip);
      return error(401, "Incorrect PIN.");
    }

    // Consume synchronously before the asynchronous session write; a correct PIN cannot mint twice.
    consumePkv(nonce);
    cookies.delete(PKV_COOKIE, { path: "/" });
    const agent = request.headers.get("user-agent");
    // A PIN step begun before recovery must not mint a session for a revoked passkey.
    const rawToken = beta
      ? await (await import("$pipeline/auth/tenant-beta-access")).createLocalBetaSessionAfterPasskey(
          user,credential,agent,new Date(Date.now()+SESSION_TTL_MS))
      : await createTenantSession(user,agent);
    if (!rawToken) return pinExpired();
    clearIpFailures(ip);
    const maxAge = SESSION_TTL_MS / 1000;
    setAuthCookie(cookies, SESSION_COOKIE, rawToken, maxAge);
    setAuthCookie(cookies, SESSION_UI_COOKIE, "1", maxAge, false);
    return ok();
  } catch (cause) {
    if (cause instanceof AuthError) return error(401, "Login unavailable. Start over.");
    return unavailable();
  } finally { releasePinCheck(nonce); }
}
