/**
 * `email_accounts` reads and writes for `/settings/email-accounts`; the writer of everything the person
 * edits, so the form actions cannot drift from what the pipeline (`src/config/email-accounts.ts`) and the
 * Context Builder read. (The pipeline writes only an OAuth mailbox's token state, `src/config/email-oauth-state.ts`.)
 * Online-only (see `lib/offline/onlineOnly.ts`).
 *
 * Secrets are write-only by design (owner, 2026-09-28): a password or OAuth refresh token is never read
 * back or rendered, only replaced. The list/get functions never select them, and `./crypto.ts`
 * deliberately has no decrypt function.
 */

import { userQuery } from "#lib/server/postgres.js";
import type { TenantId } from "$pipeline/db/tenant-id";
import { DEFAULT_MAILBOX_KIND, isMailboxKind, type MailboxKind } from "$pipeline/config/mailbox-kinds";
import type { MailOAuthProvider } from "$pipeline/ingest/mail-oauth";
import { mayBePublicHost } from "$pipeline/util/public-host";
import { encryptSecret } from "./crypto";

export class EmailAccountError extends Error {}

/** A reconnect signed in as a different mailbox than the one the card is for. */
export class OAuthIdentityMismatch extends EmailAccountError {}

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
  /** `password`, or the OAuth provider the mailbox signed in with. */
  authKind: "password" | MailOAuthProvider;
  /** The provider's error code once an OAuth grant stopped working; null while it works. */
  oauthError: string | null;
  oauthErrorAt: string | null;
  folder: string;
  kind: MailboxKind;
  customInstructions: string | null;
  ignore: string[] | null;
  /** When the mailbox was switched off; null while it is on. */
  disabledAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface EmailAccountInput {
  label: string;
  host: string;
  user: string;
  /** Blank on update keeps the existing password; required on create. Ignored for an OAuth mailbox. */
  password: string;
  folder: string;
  kind: MailboxKind;
  customInstructions: string | null;
  ignore: string[];
}

/** What the OAuth callback hands over: the mailbox the provider says signed in, its refresh token and the sheet's own fields. */
export interface OAuthAccountInput extends Omit<EmailAccountInput, "password"> {
  provider: MailOAuthProvider;
  refreshToken: string;
}

/** The form's mailbox kind; the select offers nothing else, so an unknown one is a crafted request. */
export function readMailboxKind(value: FormDataEntryValue | null): MailboxKind {
  if (!isMailboxKind(value)) throw new EmailAccountError("Choose what this account is used for.");
  return value;
}

/** Cleans the fields that are there and leaves the others out; a label, host or user that is there but blank is an error. */
function clean(patch: Partial<EmailAccountInput>): Partial<Omit<EmailAccountInput, "password">> {
  const required = (value: string | undefined, name: string) => {
    if (value === undefined) return undefined;
    if (!value.trim()) throw new EmailAccountError(`A ${name} is required.`);
    return value.trim();
  };
  const host = required(patch.host, "host");
  // Only the early, readable refusal: where a name really points is checked on every connection (`openImap`).
  if (host !== undefined && !mayBePublicHost(host)) throw new EmailAccountError("Enter the public address of your mail server, like imap.example.com.");
  return {
    label: required(patch.label, "label"),
    host,
    user: required(patch.user, "user"),
    folder: patch.folder === undefined ? undefined : patch.folder.trim() || "INBOX",
    kind: patch.kind,
    customInstructions: patch.customInstructions === undefined ? undefined : (patch.customInstructions ?? "").trim() || null,
    ignore: patch.ignore?.map((a) => a.trim()).filter(Boolean),
  };
}

/** A whole new account: what `clean` does, with the required fields demanded and the rest defaulted. */
function normalise(input: Partial<EmailAccountInput>): Omit<EmailAccountInput, "password"> {
  const n = clean({ ...input, label: input.label ?? "", host: input.host ?? "", user: input.user ?? "" });
  return {
    label: n.label!,
    host: n.host!,
    user: n.user!,
    folder: n.folder ?? "INBOX",
    kind: n.kind ?? DEFAULT_MAILBOX_KIND,
    customInstructions: n.customInstructions ?? null,
    ignore: n.ignore ?? [],
  };
}

function selectAccounts(user: TenantId, id?: string): Promise<EmailAccountRow[]> {
  return userQuery(user)<EmailAccountRow>`
    SELECT id, label, host, account_user AS "user", folder,
           auth_kind AS "authKind", oauth_error AS "oauthError", oauth_error_at AS "oauthErrorAt",
           kind, custom_instructions AS "customInstructions",
           ignore, disabled_at AS "disabledAt", created_at AS "createdAt", updated_at AS "updatedAt"
    FROM public.email_accounts
    WHERE user_id = ${user} AND (${id ?? null}::uuid IS NULL OR id = ${id ?? null}::uuid)
    ORDER BY created_at ASC`;
}

export function listEmailAccounts(user: TenantId): Promise<EmailAccountRow[]> {
  return selectAccounts(user);
}

/** One account, or null when `id` (a uuid, checked by the caller) is not this user's. */
export async function getEmailAccount(user: TenantId, id: string): Promise<EmailAccountRow | null> {
  return (await selectAccounts(user, id))[0] ?? null;
}

export async function createEmailAccount(user: TenantId, input: EmailAccountInput): Promise<{ id: string }> {
  const n = normalise(input);
  const password = (input.password ?? "").trim();
  if (!password) throw new EmailAccountError("A password is required.");

  const [row] = await userQuery(user)<{ id: string }>`
    INSERT INTO public.email_accounts
      (user_id, label, host, account_user, password, folder, kind, custom_instructions,
       ignore)
    VALUES
      (${user}, ${n.label}, ${n.host}, ${n.user}, ${encryptSecret(password)}, ${n.folder}, ${n.kind},
       ${n.customInstructions}, ${n.ignore}::jsonb)
    RETURNING id`.catch(duplicateMailbox);
  return { id: row.id };
}

/** A mailbox that signed in through the provider's OAuth consent: no password, the refresh token encrypted like one. */
export async function createOAuthEmailAccount(user: TenantId, input: OAuthAccountInput): Promise<{ id: string }> {
  const n = normalise(input);
  if (!input.refreshToken) throw new EmailAccountError("The provider sent no refresh token.");

  const [row] = await userQuery(user)<{ id: string }>`
    INSERT INTO public.email_accounts
      (user_id, label, host, account_user, password, auth_kind, oauth_refresh_token, folder, kind,
       custom_instructions, ignore)
    VALUES
      (${user}, ${n.label}, ${n.host}, ${n.user}, NULL, ${input.provider}, ${encryptSecret(input.refreshToken)}, ${n.folder},
       ${n.kind}, ${n.customInstructions}, ${n.ignore}::jsonb)
    RETURNING id`.catch(duplicateMailbox);
  return { id: row.id };
}

/**
 * Replaces an OAuth mailbox's refresh token after a fresh sign-in and clears its failure. The sign-in must be for the mailbox the
 * row is about (`address`, compared case-insensitively) and the same provider, so reconnecting can never repoint a card at another mailbox.
 */
export async function reconnectOAuthEmailAccount(
  user: TenantId, id: string, provider: MailOAuthProvider, address: string, refreshToken: string,
): Promise<void> {
  if (!refreshToken) throw new EmailAccountError("The provider sent no refresh token.");
  const [row] = await userQuery(user)<{ id: string }>`
    UPDATE public.email_accounts SET
      oauth_refresh_token = ${encryptSecret(refreshToken)}, oauth_error = NULL, oauth_error_at = NULL, updated_at = now()
    WHERE user_id = ${user} AND id = ${id} AND auth_kind = ${provider} AND lower(account_user) = lower(${address})
    RETURNING id`;
  if (row) return;
  const [exists] = await userQuery(user)<{ id: string }>`SELECT id FROM public.email_accounts WHERE user_id = ${user} AND id = ${id}`;
  if (!exists) throw new EmailAccountError(`Email account ${id} not found`);
  throw new OAuthIdentityMismatch("That sign-in was for a different mailbox than this account.");
}

/** Changes the fields `patch` has and leaves every other column as it is, so saving one field cannot undo another. */
export async function updateEmailAccount(user: TenantId, id: string, patch: Partial<EmailAccountInput>): Promise<void> {
  const n = clean(patch);
  const password = (patch.password ?? "").trim();

  // A blank password keeps the stored one. An OAuth mailbox keeps its host and login too: they belong to the
  // token, and only a fresh sign-in (`reconnectOAuthEmailAccount`) may change who it is.
  const [row] = await userQuery(user)`
    UPDATE public.email_accounts SET
      label = coalesce(${n.label ?? null}::text, label),
      host = CASE WHEN auth_kind = 'password' THEN coalesce(${n.host ?? null}::text, host) ELSE host END,
      account_user = CASE WHEN auth_kind = 'password' THEN coalesce(${n.user ?? null}::text, account_user) ELSE account_user END,
      folder = coalesce(${n.folder ?? null}::text, folder),
      kind = coalesce(${n.kind ?? null}::text, kind),
      custom_instructions = CASE WHEN ${n.customInstructions !== undefined}::boolean THEN ${n.customInstructions ?? null}::text ELSE custom_instructions END,
      ignore = coalesce(${n.ignore ?? null}::jsonb, ignore),
      updated_at = now(),
      password = CASE WHEN auth_kind = 'password' THEN coalesce(${password ? encryptSecret(password) : null}::text, password) ELSE password END
    WHERE user_id = ${user} AND id = ${id}
    RETURNING id`.catch(duplicateMailbox);
  if (!row) throw new EmailAccountError(`Email account ${id} not found`);
}

/**
 * Switches a mailbox off or back on; repeating a call changes nothing, so "off since" keeps its first moment. `updated_at` stays:
 * it says when the connection settings changed, and `mailboxStatus` would otherwise forget a failed read on every flip.
 */
export async function setEmailAccountEnabled(user: TenantId, id: string, enabled: boolean): Promise<void> {
  const [row] = await userQuery(user)<{ id: string }>`
    UPDATE public.email_accounts SET disabled_at = CASE WHEN ${enabled}::boolean THEN NULL ELSE coalesce(disabled_at, now()) END
    WHERE user_id = ${user} AND id = ${id}
    RETURNING id`;
  if (!row) throw new EmailAccountError(`Email account ${id} not found`);
}

export async function deleteEmailAccount(user: TenantId, id: string): Promise<void> {
  await userQuery(user)`DELETE FROM public.email_accounts WHERE user_id = ${user} AND id = ${id}`;
}
