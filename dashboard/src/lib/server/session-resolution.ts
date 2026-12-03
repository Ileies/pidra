// The pre-auth database call can resolve one exact digest, never read the session or account table.
import { sql } from "#lib/server/postgres.js";
import { requireTenantId, type TenantId } from "$pipeline/db/tenant-id";
import { couldBeSessionToken, hashToken } from "./session-token.js";

export interface ResolvedSession {
  readonly user: TenantId;
  /** Server-confirmed absolute expiry, not a local clock extension or cached token. */
  readonly expiresAt: number;
}

export class SessionValidationUnavailable extends Error {
  constructor() { super("Session validation unavailable"); }
}

/** Input must be the opaque HttpOnly cookie. Do not pass an account ID or caller-supplied digest. */
export async function resolveTenantSession(rawCookie: string | undefined): Promise<ResolvedSession | null> {
  if (!couldBeSessionToken(rawCookie)) return null;
  try {
    const digest = await hashToken(rawCookie);
    const row = await sql().begin("read only", async (tx) => {
      await tx`SET LOCAL statement_timeout = '2s'`;
      await tx`SET LOCAL lock_timeout = '1s'`;
      await tx`SET LOCAL idle_in_transaction_session_timeout = '2s'`;
      const [match] = await tx<{ user_id: string; expires_at: Date | string }[]>`
        SELECT user_id, expires_at FROM pidra_auth.resolve_session(${digest}::text)
      `;
      return match;
    });
    if (!row) return null;
    const expiresAt = new Date(row.expires_at).getTime();
    if (!Number.isSafeInteger(expiresAt)) throw new Error("Missing session expiry");
    if (expiresAt <= Date.now()) return null;
    return { user: requireTenantId(row.user_id), expiresAt };
  } catch {
    // The driver can include SQL parameters in its error. Never relay or log the underlying error.
    throw new SessionValidationUnavailable();
  }
}
