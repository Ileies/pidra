import { asc, eq } from "drizzle-orm";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";
import { emailAccounts } from "../db/schema";
import { decryptSecret } from "./crypto";

export interface EmailAccount {
  label: string;
  host: string;
  user: string;
  password: string;
  folder: string;
  isNewsAccount: boolean;
  customInstructions: string | null;
  aliases?: string[];
  ignore?: string[];
  // Optional SMTP overrides - derived from host when omitted
  smtp_host?: string;
  smtp_port?: number;
  smtp_secure?: boolean;
}

export function smtpHost(account: EmailAccount): string {
  if (account.smtp_host) return account.smtp_host;
  return account.host.replace(/^imap\./, "smtp.");
}

function toAccount(row: typeof emailAccounts.$inferSelect, password: string): EmailAccount {
  return {
    label: row.label,
    host: row.host,
    user: row.user,
    password,
    folder: row.folder,
    isNewsAccount: row.isNewsAccount,
    customInstructions: row.customInstructions,
    aliases: row.aliases ?? undefined,
    ignore: row.ignore ?? undefined,
    smtp_host: row.smtpHost ?? undefined,
    smtp_port: row.smtpPort ?? undefined,
    smtp_secure: row.smtpSecure ?? undefined,
  };
}

/** Reads one stored password; the context names the row's account so a per-account key can be chosen. */
export type TenantEmailSecretReader = (
  ciphertext: string, context: { userId: TenantId; accountId: string },
) => string | Promise<string>;

/** The single process-wide `CONFIG_ENCRYPTION_KEY` (single-owner deployment). */
const configKeyReader: TenantEmailSecretReader = (ciphertext) => decryptSecret(ciphertext);

/**
 * The account's `email_accounts`, decrypting each password with `readSecret`. Read fresh per call,
 * nothing is cached between runs or users. The scoped transaction ends before the reader is called.
 */
export async function loadEmailAccounts(user: TenantId, readSecret: TenantEmailSecretReader = configKeyReader): Promise<EmailAccount[]> {
  const rows = await withPipelineUser(user, (tx) => tx.select().from(emailAccounts)
    .where(eq(emailAccounts.userId, user)).orderBy(asc(emailAccounts.createdAt)));
  return Promise.all(rows.map(async (row) => toAccount(row, await readSecret(row.password, { userId: user, accountId: row.id }))));
}
