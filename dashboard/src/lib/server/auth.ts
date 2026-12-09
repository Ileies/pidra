/**
 * Login: a WebAuthn passkey assertion, then a PIN - in that order, since the PIN is only ever
 * checked once a passkey has already succeeded (`src/routes/api/auth/pin/verify`). This file holds
 * the cookies, the relying-party identity and the in-memory login state; the account-scoped tables
 * (`auth_credentials`, `auth_pin`, `auth_sessions`) live in `authStore.ts`, re-exported here, so
 * callers import everything from this one module and no raw SQL for them exists elsewhere.
 *
 * WebAuthn challenges and PIN attempt counters live in the module-level maps below rather
 * than in a table - this is one long-running Bun process (`shutdown.ts` already assumes as much),
 * and losing them on a restart just forces a fresh login, which is fine.
 */

import type { Cookies } from "@sveltejs/kit";
import { AUTH_RP_ID, AUTH_ORIGIN } from "$app/env/private";
import { randomToken } from "./session-token";
import { ownerUserId } from "$pipeline/db/owner";
import type { TenantId } from "$pipeline/db/tenant-id";

export * from "./authStore";
export { randomToken };

const SESSION_COOKIE = "pidra_session";
/**
 * A companion to `SESSION_COOKIE`, deliberately not `httpOnly`: the root layout reads it
 * client-side to decide whether to render the navbar, so mirrored routes need no server load
 * (docs/offline-mode.md). It carries no authority (`hooks.server.ts` gates every route); a spoofed
 * value only shows a navbar.
 */
const SESSION_UI_COOKIE = "pidra_ui";
const PKV_COOKIE = "pidra_pkv";
const PKV_TTL_MS = 5 * 60 * 1000; // the PIN step must follow the passkey step within 5 minutes
const CHALLENGE_TTL_MS = 60 * 1000;
const PIN_MAX_ATTEMPTS = 5;
const IP_LOCKOUT_THRESHOLD = 10;
const IP_LOCKOUT_BASE_MS = 15 * 60 * 1000;

const BOOTSTRAP_COOKIE = "pidra_bootstrap";
const BOOTSTRAP_TTL_MS = 10 * 60 * 1000;

export { SESSION_COOKIE, SESSION_UI_COOKIE, PKV_COOKIE, BOOTSTRAP_COOKIE };

/** The relying-party identity, shared by every WebAuthn call. */
export function rpConfig(): { rpID: string; rpName: string; origin: string } {
  const rpID = AUTH_RP_ID ?? "pidra.de";
  return { rpID, rpName: "PIDRA", origin: AUTH_ORIGIN ?? `https://${rpID}` };
}

// --- WebAuthn challenges (in-memory, single-use, short-lived) ---

/** A nonce store whose entries die on their own: expired ones read as absent and are swept once the map is big. */
class ExpiringMap<V> {
  #entries = new Map<string, { value: V; expiresAt: number }>();

  set(key: string, value: V, ttlMs: number): void {
    if (this.#entries.size >= 1000) { // only worth the pass once it could matter
      const now = Date.now();
      for (const [k, e] of this.#entries) if (e.expiresAt < now) this.#entries.delete(k);
    }
    this.#entries.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  get(key: string): V | undefined {
    const entry = this.#entries.get(key);
    if (entry && entry.expiresAt < Date.now()) this.#entries.delete(key);
    return this.#entries.get(key)?.value;
  }

  /** Reads and removes, so a value can be used once. */
  take(key: string): V | undefined {
    const value = this.get(key);
    this.#entries.delete(key);
    return value;
  }

  delete(key: string): void {
    this.#entries.delete(key);
  }
}

const challenges = new ExpiringMap<string>();

export function storeChallenge(nonce: string, challenge: string): void {
  challenges.set(nonce, challenge, CHALLENGE_TTL_MS);
}

export function takeChallenge(nonce: string): string | null {
  return challenges.take(nonce) ?? null;
}

// --- passkey-verified cookie value (opaque nonce -> which account's credential passed) ---

interface PkvEntry {
  credentialId: string;
  /** The account the verified passkey belongs to: the PIN step checks this account's PIN and mints its session. */
  user: TenantId;
  attempts: number;
}

const pkvStore = new ExpiringMap<PkvEntry>();

export function issuePkv(credentialId: string, user: TenantId): string {
  const nonce = randomToken();
  pkvStore.set(nonce, { credentialId, user, attempts: 0 }, PKV_TTL_MS);
  return nonce;
}

/** Returns the entry if the nonce is live and under the per-nonce attempt cap, else null. */
export function checkPkv(nonce: string | undefined): PkvEntry | null {
  const entry = nonce ? pkvStore.get(nonce) : undefined;
  return entry && entry.attempts < PIN_MAX_ATTEMPTS ? entry : null;
}

export function recordPkvAttempt(nonce: string): void {
  const entry = pkvStore.get(nonce);
  if (entry) entry.attempts += 1;
}

export function consumePkv(nonce: string): void {
  pkvStore.delete(nonce);
}

const pinInFlight = new Set<string>();

/**
 * At most one PIN check per passkey nonce at a time: without it, parallel requests all pass the
 * attempt cap in `checkPkv` before any failure is recorded, and parallel correct PINs each mint a
 * session. Pair with `releasePinCheck` in a `finally`.
 */
export function claimPinCheck(nonce: string): boolean {
  if (pinInFlight.has(nonce)) return false;
  pinInFlight.add(nonce);
  return true;
}

export function releasePinCheck(nonce: string): void {
  pinInFlight.delete(nonce);
}

// --- app lock: wrong PINs typed on the lock screen of an already signed-in device ---

const UNLOCK_MAX_FAILURES = 5;
const unlockFailures = new ExpiringMap<number>();

/** Counts a wrong lock-screen PIN for this session and returns true once the cap is reached (the caller then revokes the session). */
export function recordUnlockFailure(sessionId: string): boolean {
  const count = (unlockFailures.get(sessionId) ?? 0) + 1;
  unlockFailures.set(sessionId, count, IP_LOCKOUT_BASE_MS);
  return count >= UNLOCK_MAX_FAILURES;
}

export function clearUnlockFailures(sessionId: string): void {
  unlockFailures.delete(sessionId);
}

// --- one-time bootstrap: the setup token only ever opens the door once ---

const bootstrapNonces = new ExpiringMap<true>();

/** Called once, when `/setup` sees a matching `AUTH_SETUP_TOKEN` and zero credentials exist. */
export function issueBootstrap(): string {
  const nonce = randomToken();
  bootstrapNonces.set(nonce, true, BOOTSTRAP_TTL_MS);
  return nonce;
}

function checkBootstrap(nonce: string | undefined): boolean {
  return !!nonce && bootstrapNonces.get(nonce) === true;
}

// --- per-IP lockout, defense in depth on top of the pkv attempt cap above ---

interface IpAttempts {
  failures: number;
  lockedUntil: number;
  lockCount: number;
}

const ipAttempts = new Map<string, IpAttempts>();

export function ipLocked(ip: string): boolean {
  const entry = ipAttempts.get(ip);
  return !!entry && entry.lockedUntil > Date.now();
}

export function recordIpFailure(ip: string): void {
  const entry = ipAttempts.get(ip) ?? { failures: 0, lockedUntil: 0, lockCount: 0 };
  entry.failures += 1;
  if (entry.failures >= IP_LOCKOUT_THRESHOLD) {
    entry.lockCount += 1;
    entry.lockedUntil = Date.now() + IP_LOCKOUT_BASE_MS * 2 ** (entry.lockCount - 1);
    entry.failures = 0;
  }
  ipAttempts.set(ip, entry);
}

export function clearIpFailures(ip: string): void {
  ipAttempts.delete(ip);
}

/**
 * The account a credential-management route acts on: the logged-in session's user, or during the
 * one-time `/setup` bootstrap window (no session yet) the single owner. Otherwise the 401 to return.
 */
export function authManagerUser(event: { locals: App.Locals; cookies: Cookies }): TenantId | Response {
  if (event.locals.session) return event.locals.session.user;
  if (checkBootstrap(event.cookies.get(BOOTSTRAP_COOKIE))) return ownerUserId();
  return Response.json({ error: "unauthorized" }, { status: 401 });
}

/** A login-flow cookie: always `secure`, `lax`, site-wide; `httpOnly` unless the UI has to read it. */
export function setAuthCookie(cookies: Cookies, name: string, value: string, maxAge: number, httpOnly = true): void {
  cookies.set(name, value, { httpOnly, secure: true, sameSite: "lax", path: "/", maxAge });
}
