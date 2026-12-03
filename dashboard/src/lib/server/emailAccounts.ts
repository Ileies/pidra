/**
 * `email_accounts` reads and writes for `/settings/email-accounts`; the single writer, so the form
 * actions cannot drift from what the pipeline (`src/config/email-accounts.ts`) and the Context
 * Builder read. Online-only (see `lib/offline/onlineOnly.ts`).
 *
 * Passwords are write-only by design (owner, 2026-09-28): never read back or rendered, only
 * replaced. The list/get functions never select `password`, and `./crypto.ts` deliberately has no
 * decrypt function.
 */

import { userQuery } from "#lib/server/postgres.js";
import type { TenantId } from "$pipeline/db/tenant-id";
import { encryptSecret } from "./crypto";

export class EmailAccountError extends Error {}

/** `email_accounts_owner_key` makes (host, login) unique per owner; report it as a form error, not a 500. */
function duplicateMailbox(err: unknown): never {
  if (typeof err === "object" && err !== null && "code" in err && err.code === "23505") {
    throw new EmailAccountError("That mailbox (host and login) is already connected.");
  }
  throw err;
}

export interface EmailAccountRow {
  id: string;
  label: string;
  host: string;
  user: string;
  folder: string;
  isNewsAccount: boolean;
  customInstructions: string | null;
  aliases: string[] | null;
  ignore: string[] | null;
  smtpHost: string | null;
  smtpPort: number | null;
  smtpSecure: boolean | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface EmailAccountInput {
  label: string;
  host: string;
  user: string;
  /** Blank on update keeps the existing password; required on create. */
  password: string;
  folder: string;
  isNewsAccount: boolean;
  customInstructions: string | null;
  aliases: string[];
  ignore: string[];
  smtpHost: string | null;
  smtpPort: number | null;
  smtpSecure: boolean;
}

function normalise(input: Partial<EmailAccountInput>): Omit<EmailAccountInput, "password"> {
  const label = (input.label ?? "").trim();
  const host = (input.host ?? "").trim();
  const user = (input.user ?? "").trim();
  if (!label) throw new EmailAccountError("A label is required.");
  if (!host) throw new EmailAccountError("A host is required.");
  if (!user) throw new EmailAccountError("A user is required.");

  const smtpPort = input.smtpPort ?? null;
  if (smtpPort !== null && (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535)) {
    throw new EmailAccountError("SMTP port must be an integer between 1 and 65535.");
  }

  return {
    label,
    host,
    user,
    folder: (input.folder ?? "").trim() || "INBOX",
    isNewsAccount: !!input.isNewsAccount,
    customInstructions: (input.customInstructions ?? "").trim() || null,
    aliases: (input.aliases ?? []).map((a) => a.trim()).filter(Boolean),
    ignore: (input.ignore ?? []).map((a) => a.trim()).filter(Boolean),
    smtpHost: (input.smtpHost ?? "").trim() || null,
    smtpPort,
    smtpSecure: !!input.smtpSecure,
  };
}

export async function listEmailAccounts(user: TenantId): Promise<EmailAccountRow[]> {
  return userQuery(user)<EmailAccountRow>`
    SELECT id, label, host, account_user AS "user", folder,
           is_news_account AS "isNewsAccount", custom_instructions AS "customInstructions",
           aliases, ignore, smtp_host AS "smtpHost", smtp_port AS "smtpPort", smtp_secure AS "smtpSecure",
           created_at AS "createdAt", updated_at AS "updatedAt"
    FROM public.email_accounts WHERE user_id = ${user} ORDER BY created_at ASC`;
}

export async function createEmailAccount(user: TenantId, input: EmailAccountInput): Promise<{ id: string }> {
  const n = normalise(input);
  const password = (input.password ?? "").trim();
  if (!password) throw new EmailAccountError("A password is required.");

  const [row] = await userQuery(user)<{ id: string }>`
    INSERT INTO public.email_accounts
      (user_id, label, host, account_user, password, folder, is_news_account, custom_instructions,
       aliases, ignore, smtp_host, smtp_port, smtp_secure)
    VALUES
      (${user}, ${n.label}, ${n.host}, ${n.user}, ${encryptSecret(password)}, ${n.folder}, ${n.isNewsAccount},
       ${n.customInstructions}, ${n.aliases}::jsonb, ${n.ignore}::jsonb,
       ${n.smtpHost}, ${n.smtpPort}, ${n.smtpSecure})
    RETURNING id`.catch(duplicateMailbox);
  return { id: row.id };
}

export async function updateEmailAccount(user: TenantId, id: string, input: EmailAccountInput): Promise<void> {
  const n = normalise(input);
  const password = (input.password ?? "").trim();

  // A blank password keeps the stored one.
  const [row] = await userQuery(user)`
    UPDATE public.email_accounts SET
      label = ${n.label}, host = ${n.host}, account_user = ${n.user}, folder = ${n.folder},
      is_news_account = ${n.isNewsAccount}, custom_instructions = ${n.customInstructions},
      aliases = ${n.aliases}::jsonb, ignore = ${n.ignore}::jsonb,
      smtp_host = ${n.smtpHost}, smtp_port = ${n.smtpPort}, smtp_secure = ${n.smtpSecure},
      updated_at = now(),
      password = coalesce(${password ? encryptSecret(password) : null}, password)
    WHERE user_id = ${user} AND id = ${id}
    RETURNING id`.catch(duplicateMailbox);
  if (!row) throw new EmailAccountError(`Email account ${id} not found`);
}

export async function deleteEmailAccount(user: TenantId, id: string): Promise<void> {
  await userQuery(user)`DELETE FROM public.email_accounts WHERE user_id = ${user} AND id = ${id}`;
}
