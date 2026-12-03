import { asc, eq } from "drizzle-orm";
import { withPipelineUser, type TenantTransaction } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";
import { db, emailAccounts } from "../db";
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

function readAccountRows(db: Pick<TenantTransaction, "select">, owner: TenantId | "legacy") {
  return db.select().from(emailAccounts)
    .where(owner === "legacy" ? undefined : eq(emailAccounts.userId, owner))
    .orderBy(asc(emailAccounts.createdAt));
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

let _accounts: EmailAccount[] | null = null;

/** Reads `email_accounts`, decrypting each password. Memoized for the life of the process, same
 *  as the old JSON loader - the pipeline and the Context Builder are both one-shot runs. */
export async function loadEmailAccounts(): Promise<EmailAccount[]> {
  if (_accounts) return _accounts;

  const rows = await readAccountRows(db, "legacy");
  _accounts = rows.map((row) => toAccount(row, decryptSecret(row.password)));
  return _accounts;
}

/** Locally supplied reader; no default or inheritance of the single-owner encryption key. */
export type TenantEmailSecretReader = (
  ciphertext: string, context: { userId: TenantId; accountId: string },
) => string | Promise<string>;

/** The scoped transaction ends before calling the reader. Nothing is cached between runs/users. */
export async function loadTenantEmailAccounts(user: TenantId, readSecret: TenantEmailSecretReader): Promise<EmailAccount[]> {
  const rows = await withPipelineUser(user, (tx) => readAccountRows(tx, user));
  return Promise.all(rows.map(async (row) => toAccount(row, await readSecret(row.password, { userId: user, accountId: row.id }))));
}
