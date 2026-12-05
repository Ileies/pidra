// Operator-side account management: find, list and create accounts through the execute-only
// `pidra_auth` directory functions (migration 0014), then issue one-time access codes. Used by
// `scripts/accounts.ts` and the admin page; never by a request that is not an admin's.
import { sql } from "drizzle-orm";
import { db } from "../db";
import { requireTenantId, type TenantId } from "../db/tenant-id";
import { issueAccessGrant, type AccessKind } from "./tenant-beta-access";

export interface AccountSummary {
  user: TenantId;
  email: string;
  role: "user" | "admin";
  status: string;
  createdAt: Date;
  hasPasskey: boolean;
  invitePending: boolean;
}

export class AccountError extends Error {}

/** Lifetimes of the one-time codes: a first sign-in invite outlives a recovery link, which should be used at once. */
export const ACCESS_TTL_MS: Record<AccessKind, number> = { invite: 7 * 24 * 3600_000, recovery: 24 * 3600_000 };

const normalise = (email: string) => email.trim();

export async function findAccount(email: string): Promise<{ user: TenantId; role: string; status: string } | null> {
  const [row] = await db.execute<{ user_id: string; role: string; status: string }>(
    sql`SELECT user_id, role, status FROM pidra_auth.find_account(${normalise(email)}::text)`);
  return row ? { user: requireTenantId(row.user_id), role: row.role, status: row.status } : null;
}

export async function listAccounts(): Promise<AccountSummary[]> {
  const rows = await db.execute<{
    user_id: string; email: string; role: "user" | "admin"; status: string; created_at: Date | string;
    has_passkey: boolean; invite_pending: boolean;
  }>(sql`SELECT * FROM pidra_auth.list_accounts()`);
  return rows.map((r) => ({
    user: requireTenantId(r.user_id), email: r.email, role: r.role, status: r.status,
    createdAt: new Date(r.created_at), hasPasskey: r.has_passkey, invitePending: r.invite_pending,
  }));
}

/** A new verified reader account (never an admin). Throws `AccountError` for a bad or taken address. */
export async function createAccount(email: string): Promise<TenantId> {
  const address = normalise(email);
  if (await findAccount(address)) throw new AccountError("An account with this address already exists.");
  try {
    const [row] = await db.execute<{ id: string }>(sql`SELECT pidra_auth.create_account(${address}::text) AS id`);
    return requireTenantId(row?.id);
  } catch (error) {
    const code = (error as { errno?: string; cause?: { errno?: string } }).errno ?? (error as { cause?: { errno?: string } }).cause?.errno;
    if (code === "23505") throw new AccountError("An account with this address already exists.");
    if (code === "22023") throw new AccountError("That is not a valid e-mail address.");
    throw error;
  }
}

/** A fresh single-use code for an existing active account; the caller shows it once. */
export async function issueAccountAccess(user: TenantId, kind: AccessKind, now = Date.now()): Promise<{ code: string; expiresAt: Date }> {
  const expiresAt = new Date(now + ACCESS_TTL_MS[kind]);
  return { code: await issueAccessGrant(user, kind, expiresAt), expiresAt };
}
