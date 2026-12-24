import { and, asc, eq, isNull } from "drizzle-orm";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";
import { emailAccounts } from "../db/schema";
import { isMailOAuthProvider, type MailOAuthProvider } from "../ingest/mail-oauth";
import { decryptSecret } from "./crypto";
import type { MailboxKind } from "./mailbox-kinds";

/** What an OAuth mailbox signs in with: the decrypted refresh token, plus the row it is written back to when the provider rotates or revokes it. */
export interface EmailAccountOAuth {
  provider: MailOAuthProvider;
  refreshToken: string;
  userId: TenantId;
  accountId: string;
  /** The grant was already marked dead (`email_accounts.oauth_error`); a working refresh clears it. */
  failed: boolean;
}

export interface EmailAccount {
  label: string;
  host: string;
  user: string;
  /** Empty for an OAuth mailbox: `openImap` signs in with `oauth` instead. */
  password: string;
  folder: string;
  kind: MailboxKind;
  customInstructions: string | null;
  ignore?: string[];
  oauth?: EmailAccountOAuth;
}

function toAccount(row: typeof emailAccounts.$inferSelect, user: TenantId, secret: string): EmailAccount {
  const account = {
    label: row.label,
    host: row.host,
    user: row.user,
    folder: row.folder,
    kind: row.kind,
    customInstructions: row.customInstructions,
    ignore: row.ignore ?? undefined,
  };
  if (row.authKind === "password") return { ...account, password: secret };
  if (!isMailOAuthProvider(row.authKind)) throw new Error(`Email account ${row.id} has an unknown sign-in kind`);
  return {
    ...account,
    password: "",
    oauth: { provider: row.authKind, refreshToken: secret, userId: user, accountId: row.id, failed: row.oauthError !== null },
  };
}

/** Reads one stored secret (a password or an OAuth refresh token); the context names the row's account so a per-account key can be chosen. */
export type TenantEmailSecretReader = (
  ciphertext: string, context: { userId: TenantId; accountId: string },
) => string | Promise<string>;

/** The single process-wide `CONFIG_ENCRYPTION_KEY` (single-owner deployment). */
const configKeyReader: TenantEmailSecretReader = (ciphertext) => decryptSecret(ciphertext);

/**
 * The account's `email_accounts` to read mail from, decrypting each password or refresh token with `readSecret`. A mailbox that is
 * switched off (`disabled_at`) is left out, so no caller connects to it. Read fresh per call,
 * nothing is cached between runs or users. The scoped transaction ends before the reader is called.
 */
export async function loadEmailAccounts(user: TenantId, readSecret: TenantEmailSecretReader = configKeyReader): Promise<EmailAccount[]> {
  const rows = await withPipelineUser(user, (tx) => tx.select().from(emailAccounts)
    .where(and(eq(emailAccounts.userId, user), isNull(emailAccounts.disabledAt))).orderBy(asc(emailAccounts.createdAt)));
  return Promise.all(rows.map(async (row) => {
    // The table's credential check guarantees the matching secret exists; a null here means the check was bypassed.
    const ciphertext = row.authKind === "password" ? row.password : row.oauthRefreshToken;
    if (ciphertext === null) throw new Error(`Email account ${row.id} has no stored credential`);
    return toAccount(row, user, await readSecret(ciphertext, { userId: user, accountId: row.id }));
  }));
}
