// Account-scoped credential/PIN/session management. No tenant identity from request form data.
import { userQuery } from "#lib/server/postgres.js";
import type { TenantId } from "$pipeline/db/tenant-id";
import { AuthError, type CredentialRow, type SessionRow } from "./auth";
import { hashToken, randomToken, SESSION_TTL_MS } from "./session-token";

export async function listTenantCredentials(user: TenantId, rpId: string): Promise<CredentialRow[]> {
  return userQuery(user)<CredentialRow>`
    SELECT id, credential_id AS "credentialId", rp_id AS "rpId", public_key AS "publicKey",
           counter, device_label AS "deviceLabel", transports,
           created_at AS "createdAt", last_used_at AS "lastUsedAt"
    FROM public.auth_credentials
    WHERE user_id = ${user} AND rp_id = ${rpId}
    ORDER BY created_at ASC, id ASC
  `;
}

/** Only an already authenticated account can use this; a registered key alone is not a session. */
export async function touchTenantCredential(user: TenantId, id: string, rpId: string, counter: number): Promise<boolean> {
  const rows = await userQuery(user)<{ id: string }>`
    UPDATE public.auth_credentials SET counter = greatest(counter, ${counter}), last_used_at = now()
    WHERE user_id = ${user} AND id = ${id} AND rp_id = ${rpId}
    RETURNING id
  `;
  return rows.length === 1;
}

export type TenantLoginCredential = Pick<CredentialRow, "id" | "credentialId" | "publicKey" | "counter" | "transports">;

/** Exact owned credential read; the authorized account must already be bound by the caller. */
export async function findTenantLoginCredential(user: TenantId, id: string, rpId: string): Promise<TenantLoginCredential | null> {
  const [row] = await userQuery(user)<TenantLoginCredential>`
    SELECT id, credential_id AS "credentialId", public_key AS "publicKey", counter, transports
    FROM public.auth_credentials
    WHERE user_id = ${user} AND credential_id = ${id} AND rp_id = ${rpId}
    LIMIT 1
  `;
  return row ?? null;
}

/** Call only after verifying the assertion; a racing counter change must not authorize a PIN step. */
export async function advanceTenantLoginCounter(
  user: TenantId, credential: TenantLoginCredential, rpId: string, counter: number,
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

export async function setTenantPin(user: TenantId, rawPin: string): Promise<void> {
  if (!/^\d{6,10}$/.test(rawPin)) throw new AuthError("PIN must be 6-10 digits.");
  const digest = await Bun.password.hash(rawPin, { algorithm: "argon2id" });
  await userQuery(user)`
    INSERT INTO public.auth_pin (user_id, pin_hash)
    VALUES (${user}, ${digest})
    ON CONFLICT (user_id) DO UPDATE SET pin_hash = excluded.pin_hash, updated_at = now()
  `;
}

export async function verifyTenantPin(user: TenantId, rawPin: string): Promise<boolean> {
  if (!/^\d{6,10}$/.test(rawPin)) return false;
  const [row] = await userQuery(user)<{ pinHash: string }>`
    SELECT pin_hash AS "pinHash" FROM public.auth_pin WHERE user_id = ${user}
  `;
  return row ? Bun.password.verify(rawPin, row.pinHash) : false;
}

/** Call only after verified login/recovery. Accounts that are not active cannot mint sessions. */
export async function createTenantSession(user: TenantId, userAgent: string | null): Promise<string> {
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

export async function listTenantSessions(user: TenantId): Promise<SessionRow[]> {
  return userQuery(user)<SessionRow>`
    SELECT id, created_at AS "createdAt", expires_at AS "expiresAt",
           last_seen_at AS "lastSeenAt", user_agent AS "userAgent"
    FROM public.auth_sessions
    WHERE user_id = ${user} AND expires_at > now()
    ORDER BY last_seen_at DESC NULLS LAST, id
  `;
}

export async function revokeTenantSession(user: TenantId, id: string): Promise<boolean> {
  if (!/^[\da-f]{64}$/.test(id)) return false;
  const rows = await userQuery(user)<{ id: string }>`
    DELETE FROM public.auth_sessions WHERE user_id = ${user} AND id = ${id} RETURNING id
  `;
  return rows.length === 1;
}
