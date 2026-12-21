// Pipeline-side writes to an OAuth mailbox's token state: a rotated refresh token and the dead-grant marker.
// A narrow second writer of `email_accounts` on purpose: the process that redeems a refresh token is the only one that sees the
// provider rotate or revoke it. The dashboard's `emailAccounts.ts` stays the writer of everything the person edits.
import { and, eq, ne } from "drizzle-orm";
import { emailAccounts } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";
import { encryptSecret } from "./crypto";

/** The grant works: stores the provider's replacement refresh token if it sent one and clears an earlier failure. */
export async function recordGrantWorking(user: TenantId, accountId: string, rotatedRefreshToken?: string): Promise<void> {
  await withPipelineUser(user, (tx) => tx.update(emailAccounts)
    .set({
      ...(rotatedRefreshToken ? { oauthRefreshToken: encryptSecret(rotatedRefreshToken) } : {}),
      oauthError: null,
      oauthErrorAt: null,
    })
    .where(and(eq(emailAccounts.userId, user), eq(emailAccounts.id, accountId), ne(emailAccounts.authKind, "password"))));
}

/** The provider refused the refresh token (`code` is its error code, `^[a-z_]{1,64}$`): the dashboard shows "reconnect". */
export async function recordGrantFailed(user: TenantId, accountId: string, code: string): Promise<void> {
  await withPipelineUser(user, (tx) => tx.update(emailAccounts)
    .set({ oauthError: code, oauthErrorAt: new Date().toISOString() })
    .where(and(eq(emailAccounts.userId, user), eq(emailAccounts.id, accountId), ne(emailAccounts.authKind, "password"))));
}
