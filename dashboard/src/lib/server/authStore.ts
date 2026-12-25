/**
 * The account-scoped tables behind login: `auth_credentials`, `auth_pin` and `auth_sessions`, the
 * single writer for them (re-exported by `auth.ts`, which every caller imports). Every function
 * takes the account as `user`: before a session exists it comes from the two pre-authentication
 * lookups below (`resolveCredentialUser`, the session resolver), which return exactly one account
 * for exactly one proof; after authentication it is `locals.session.user`. Never a request value.
 */

import { sql, userQuery } from "#lib/server/postgres.js";
import { requireTenantId, type TenantId } from "$pipeline/db/tenant-id";
import { hashToken, randomToken, SESSION_TTL_MS } from "./session-token";
import { resolveTenantSession } from "./session-resolution";

export class AuthError extends Error {}

const SESSION_TOUCH_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000; // only rewrite once a day
const SESSION_TOUCH_PROCESS_INTERVAL_MS = 60 * 60 * 1000; // and this process asks at most hourly per session
const lastTouchAsked = new Map<string, number>();

// --- account lookup before authentication ---

/**
 * The account owning a passkey, for the login's discoverable-credential step: the execute-only
 * `pidra_auth.resolve_credential` (migration 0014) answers for one exact credential id and relying
 * party, active verified accounts only. A candidate, not an authentication: the assertion still has
 * to verify against that account's stored key. A database failure throws; it never reads as "unknown".
 */
export async function resolveCredentialUser(credentialId: string, rpId: string): Promise<TenantId | null> {
  if (typeof credentialId !== "string" || credentialId.length === 0 || credentialId.length > 1364) return null;
  const rows = await sql().begin("read only", async (tx) => {
    await tx`SET LOCAL statement_timeout = '2s'`;
    return tx<{ user_id: string }[]>`SELECT user_id FROM pidra_auth.resolve_credential(${credentialId}::text, ${rpId}::text)`;
  });
  return rows[0] ? requireTenantId(rows[0].user_id) : null;
}

export interface AccountRow {
  email: string;
  role: "user" | "admin";
}

/** The signed-in account's own row (`own_account_read`). Null only if the row vanished since the session was resolved. */
export async function getAccount(user: TenantId): Promise<AccountRow | null> {
  const [row] = await userQuery(user)<AccountRow>`SELECT email, role FROM public.users WHERE id = ${user}`;
  return row ?? null;
}

// --- credentials ---

export interface CredentialRow {
  id: string;
  credentialId: string;
  rpId: string;
  publicKey: string;
  counter: number;
  deviceLabel: string | null;
  transports: string[] | null;
  createdAt: string | null;
  lastUsedAt: string | null;
}

/**
 * Scoped to the account and to `rpId`: dev (`localhost`) and prod (`pidra.de`) share this table
 * (same `DATABASE_URL`) and a credential bound to one RP ID can never authenticate the other, so
 * an unscoped read would mix them (`excludeCredentials`, `hasCredentials`, `findLoginCredential`).
 */
export async function listCredentials(user: TenantId, rpId: string): Promise<CredentialRow[]> {
  return userQuery(user)<CredentialRow>`
    SELECT id, credential_id AS "credentialId", rp_id AS "rpId", public_key AS "publicKey",
           counter, device_label AS "deviceLabel", transports,
           created_at AS "createdAt", last_used_at AS "lastUsedAt"
    FROM public.auth_credentials
    WHERE user_id = ${user} AND rp_id = ${rpId}
    ORDER BY created_at ASC, id ASC
  `;
}

export async function hasCredentials(user: TenantId, rpId: string): Promise<boolean> {
  const [row] = await userQuery(user)`
    SELECT 1 FROM public.auth_credentials WHERE user_id = ${user} AND rp_id = ${rpId} LIMIT 1
  `;
  return !!row;
}

export type LoginCredential = Pick<CredentialRow, "id" | "credentialId" | "publicKey" | "counter" | "transports">;

/** Exact owned credential read; the account must already be bound by the caller (never a request value). */
export async function findLoginCredential(user: TenantId, credentialId: string, rpId: string): Promise<LoginCredential | null> {
  const [row] = await userQuery(user)<LoginCredential>`
    SELECT id, credential_id AS "credentialId", public_key AS "publicKey", counter, transports
    FROM public.auth_credentials
    WHERE user_id = ${user} AND credential_id = ${credentialId} AND rp_id = ${rpId}
    LIMIT 1
  `;
  return row ?? null;
}

/** Call only after verifying the assertion; a racing counter change must not authorize a PIN step. */
export async function advanceLoginCounter(
  user: TenantId, credential: LoginCredential, rpId: string, counter: number,
): Promise<boolean> {
  if (!Number.isInteger(counter) || counter < 0 || counter > 2_147_483_647
    || ((counter !== 0 || credential.counter !== 0) && counter <= credential.counter)) return false;
  const [row] = await userQuery(user)<{ touched: boolean }>`
    UPDATE public.auth_credentials SET counter = ${counter}, last_used_at = now()
    WHERE user_id = ${user} AND id = ${credential.id} AND credential_id = ${credential.credentialId}
      AND rp_id = ${rpId} AND public_key = ${credential.publicKey} AND counter = ${credential.counter}
    RETURNING true AS touched
  `;
  return row?.touched === true;
}

export async function addCredential(user: TenantId, input: {
  credentialId: string;
  rpId: string;
  publicKey: string;
  counter: number;
  deviceLabel?: string;
  transports?: string[];
}): Promise<void> {
  await userQuery(user)`
    INSERT INTO public.auth_credentials (user_id, credential_id, rp_id, public_key, counter, device_label, transports)
    VALUES (${user}, ${input.credentialId}, ${input.rpId}, ${input.publicKey}, ${input.counter},
            ${input.deviceLabel ?? null}, ${input.transports ?? []}::jsonb)
  `;
}

/** Refuses to remove the account's last passkey for this relying party, even for an id that is not its own. */
export async function deleteCredential(user: TenantId, id: string, rpId: string): Promise<void> {
  const [row] = await userQuery(user)<{ spare: number }>`
    WITH spare AS (
      SELECT count(*)::int AS n FROM public.auth_credentials
      WHERE user_id = ${user} AND id != ${id} AND rp_id = ${rpId}
    ), removed AS (
      DELETE FROM public.auth_credentials
      WHERE user_id = ${user} AND id = ${id} AND rp_id = ${rpId} AND (SELECT n FROM spare) > 0
      RETURNING id
    )
    SELECT n AS spare FROM spare
  `;
  if ((row?.spare ?? 0) === 0) {
    throw new AuthError("Can't remove the last passkey - you would be locked out.");
  }
}

// --- PIN ---

export async function hasPin(user: TenantId): Promise<boolean> {
  const [row] = await userQuery(user)`SELECT 1 FROM public.auth_pin WHERE user_id = ${user} LIMIT 1`;
  return !!row;
}

export async function setPin(user: TenantId, rawPin: string): Promise<void> {
  if (!/^\d{6,10}$/.test(rawPin)) throw new AuthError("PIN must be 6-10 digits.");
  const digest = await Bun.password.hash(rawPin, { algorithm: "argon2id" });
  await userQuery(user)`
    INSERT INTO public.auth_pin (user_id, pin_hash)
    VALUES (${user}, ${digest})
    ON CONFLICT (user_id) DO UPDATE SET pin_hash = excluded.pin_hash, updated_at = now()
  `;
}

export async function verifyPin(user: TenantId, rawPin: string): Promise<boolean> {
  if (!/^\d{6,10}$/.test(rawPin)) return false;
  const [row] = await userQuery(user)<{ pinHash: string }>`
    SELECT pin_hash AS "pinHash" FROM public.auth_pin WHERE user_id = ${user}
  `;
  return row ? Bun.password.verify(rawPin, row.pinHash) : false;
}

// --- sessions ---

export interface SessionRow {
  id: string;
  createdAt: string | null;
  expiresAt: string;
  lastSeenAt: string | null;
  userAgent: string | null;
}

/** Call only after verified login. Accounts that are not active and verified cannot mint sessions. */
export async function createSession(user: TenantId, userAgent: string | null): Promise<string> {
  const raw = randomToken();
  const id = await hashToken(raw);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  const [row] = await userQuery(user)<{ issued: boolean }>`
    WITH issued_session AS (
      INSERT INTO public.auth_sessions (user_id, id, expires_at, last_seen_at, user_agent)
      SELECT id, ${id}, ${expiresAt}::timestamptz, now(), ${userAgent}
      FROM public.users WHERE id = ${user} AND status = 'active' AND email_verified_at IS NOT NULL AND deleted_at IS NULL
      RETURNING true AS issued
    )
    SELECT issued FROM issued_session
  `;
  if (row?.issued !== true) throw new AuthError("Session could not be created");
  return raw;
}

/**
 * Validates the raw cookie value on every request. The account is not known yet, so the cookie goes
 * to the execute-only `pidra_auth.resolve_session` (`session-resolution.ts`), which answers for one
 * exact digest of an active, verified account and nothing else. `last_seen_at` is touched at most
 * once a day (and asked about at most hourly per session per process). A database failure throws
 * `SessionValidationUnavailable`: an outage must not read as logout.
 */
export async function validateSession(rawToken: string | undefined): Promise<{ id: string; user: TenantId } | null> {
  const resolved = await resolveTenantSession(rawToken);
  if (!resolved || !rawToken) return null;
  const user = resolved.user;
  const id = await hashToken(rawToken);
  const now = Date.now();
  if (now - (lastTouchAsked.get(id) ?? 0) > SESSION_TOUCH_PROCESS_INTERVAL_MS) {
    if (lastTouchAsked.size >= 5000) lastTouchAsked.clear();
    lastTouchAsked.set(id, now);
    await userQuery(user)`
      UPDATE public.auth_sessions SET last_seen_at = now()
      WHERE user_id = ${user} AND id = ${id}
        AND (last_seen_at IS NULL OR last_seen_at < now() - make_interval(secs => ${SESSION_TOUCH_MIN_INTERVAL_MS / 1000}::float8))
    `;
  }
  return { id, user };
}

export async function revokeSessionByToken(user: TenantId, rawToken: string): Promise<void> {
  await userQuery(user)`DELETE FROM public.auth_sessions WHERE user_id = ${user} AND id = ${await hashToken(rawToken)}`;
}

/** `id` is the stored digest; a raw token or a session of another account revokes nothing. */
export async function revokeSessionById(user: TenantId, id: string): Promise<boolean> {
  if (!/^[\da-f]{64}$/.test(id)) return false;
  const rows = await userQuery(user)<{ id: string }>`
    DELETE FROM public.auth_sessions WHERE user_id = ${user} AND id = ${id} RETURNING id
  `;
  return rows.length === 1;
}

/** Signs the account out everywhere except the session `keepId` (its stored digest); returns how many ended. */
export async function revokeOtherSessions(user: TenantId, keepId: string): Promise<number> {
  const rows = await userQuery(user)<{ id: string }>`
    DELETE FROM public.auth_sessions WHERE user_id = ${user} AND id <> ${keepId} RETURNING id
  `;
  return rows.length;
}

export async function listSessions(user: TenantId): Promise<SessionRow[]> {
  return userQuery(user)<SessionRow>`
    SELECT id, created_at AS "createdAt", expires_at AS "expiresAt",
           last_seen_at AS "lastSeenAt", user_agent AS "userAgent"
    FROM public.auth_sessions
    WHERE user_id = ${user} AND expires_at > now()
    ORDER BY last_seen_at DESC NULLS LAST, id
  `;
}

/**
 * What a new passkey of this account is registered under: the e-mail as the visible name and the
 * account id (16 bytes) as the WebAuthn user handle, so a discoverable passkey is labelled with the
 * right account in the password manager and two accounts never share a user handle.
 */
export async function passkeyIdentity(user: TenantId): Promise<{ userName: string; userDisplayName: string; userID: Uint8Array<ArrayBuffer> } | null> {
  const account = await getAccount(user);
  if (!account) return null;
  return { userName: account.email, userDisplayName: account.email, userID: Uint8Array.from(Buffer.from(user.replaceAll("-", ""), "hex")) };
}
