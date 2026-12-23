/**
 * The dashboard's half of mailbox OAuth2 (Google, Microsoft): `beginMailOAuth` builds the provider's authorize URL and parks the
 * flow, `completeMailOAuth` redeems the code and writes the mailbox. The provider-neutral parts (URLs, PKCE, token calls) are
 * `$pipeline/ingest/mail-oauth`; the pipeline later refreshes the stored token itself (`src/ingest/mail-access-token.ts`).
 *
 * A parked flow lives in process memory only, like the WebAuthn challenges in `./auth.ts`: single use, 10 minutes, bound to the signed-in
 * account and the provider. A dashboard restart in the middle of a sign-in simply makes the callback answer "expired".
 */

import {
  MAIL_GOOGLE_CLIENT_ID, MAIL_GOOGLE_CLIENT_SECRET, MAIL_MICROSOFT_CLIENT_ID, MAIL_MICROSOFT_CLIENT_SECRET,
} from "$app/env/private";
import type { TenantId } from "$pipeline/db/tenant-id";
import {
  buildAuthorizeUrl, exchangeCode, grantsMail, idTokenAddress, MAIL_OAUTH, MAIL_OAUTH_PROVIDERS, OAuthGrantError, OAuthRequestError,
  pkcePair, randomState, type MailOAuthClient, type MailOAuthProvider,
} from "$pipeline/ingest/mail-oauth";
import { rpConfig } from "./auth";
import { createOAuthEmailAccount, EmailAccountError, OAuthIdentityMismatch, reconnectOAuthEmailAccount, type EmailAccountInput } from "./emailAccounts";

const FLOW_TTL_MS = 10 * 60 * 1000;
const MAX_FLOWS = 200;
const MAX_FLOWS_PER_USER = 5;

/** What the sheet filled in before leaving for the provider; host and login come from the provider's answer. */
export type OAuthAddFields = Pick<EmailAccountInput, "label" | "folder" | "isNewsAccount" | "customInstructions" | "ignore">;

export type OAuthIntent =
  | { kind: "add"; fields: OAuthAddFields }
  | { kind: "reconnect"; accountId: string };

interface Flow {
  user: TenantId;
  provider: MailOAuthProvider;
  intent: OAuthIntent;
  verifier: string;
  redirectUri: string;
  expiresAt: number;
}

const flows = new Map<string, Flow>();

export class MailOAuthNotConfigured extends Error {}

function clientFor(provider: MailOAuthProvider): MailOAuthClient | null {
  const [clientId, clientSecret] = provider === "google"
    ? [MAIL_GOOGLE_CLIENT_ID, MAIL_GOOGLE_CLIENT_SECRET]
    : [MAIL_MICROSOFT_CLIENT_ID, MAIL_MICROSOFT_CLIENT_SECRET];
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

export function mailOAuthConfigured(provider: MailOAuthProvider): boolean {
  return clientFor(provider) !== null;
}

/** The exact URL to register as the redirect URI with the provider; derived from the configured origin, never from the request's Host. */
export function redirectUriFor(provider: MailOAuthProvider): string {
  return `${rpConfig().origin}/settings/email-accounts/oauth/${provider}/callback`;
}

function sweep(now: number): void {
  for (const [state, flow] of flows) if (flow.expiresAt <= now) flows.delete(state);
}

/** Parks a flow and returns the provider URL to send the browser to. Throws `MailOAuthNotConfigured` without the app's credentials. */
export function beginMailOAuth(user: TenantId, provider: MailOAuthProvider, intent: OAuthIntent, loginHint?: string, now = Date.now()): string {
  const client = clientFor(provider);
  if (!client) throw new MailOAuthNotConfigured(`${MAIL_OAUTH[provider].name} sign-in is not configured`);

  sweep(now);
  const own = [...flows].filter(([, flow]) => flow.user === user);
  // Oldest first (Map keeps insertion order): a person who abandons sign-ins cannot pile up memory, nor lock others out.
  for (const [state] of own.slice(0, Math.max(0, own.length - MAX_FLOWS_PER_USER + 1))) flows.delete(state);
  while (flows.size >= MAX_FLOWS) flows.delete(flows.keys().next().value!);

  const state = randomState();
  const { verifier, challenge } = pkcePair();
  const redirectUri = redirectUriFor(provider);
  flows.set(state, { user, provider, intent, verifier, redirectUri, expiresAt: now + FLOW_TTL_MS });
  return buildAuthorizeUrl(provider, { clientId: client.clientId, redirectUri, state, challenge, loginHint });
}

/** The outcomes `/settings/email-accounts?oauth=<code>` can show. */
export const OAUTH_NOTICES = {
  connected: { ok: true, text: "Mailbox connected." },
  reconnected: { ok: true, text: "Mailbox reconnected." },
  denied: { ok: false, text: "The sign-in was cancelled, so nothing was connected." },
  expired: { ok: false, text: "That sign-in expired or was already used. Start it again." },
  scope: { ok: false, text: "PIDRA was not allowed to read the mail. Sign in again and leave the mail permission ticked." },
  mismatch: { ok: false, text: "You signed in as a different mailbox than this account. Reconnect with the same address." },
  duplicate: { ok: false, text: "That mailbox is already connected. Use Reconnect in the list if it stopped working." },
  not_found: { ok: false, text: "That account no longer exists or signs in another way." },
  not_configured: { ok: false, text: "Signing in with this provider is not set up on this server yet." },
  failed: { ok: false, text: "The provider did not complete the sign-in. Try again." },
} as const;

export type OAuthNotice = keyof typeof OAUTH_NOTICES;

export function oauthNotice(code: string | null): { code: OAuthNotice; ok: boolean; text: string } | null {
  return code !== null && Object.hasOwn(OAUTH_NOTICES, code) ? { code: code as OAuthNotice, ...OAUTH_NOTICES[code as OAuthNotice] } : null;
}

/** Which providers this server has credentials for, for the sheet's sign-in buttons. */
export function mailOAuthAvailability(): Record<MailOAuthProvider, boolean> {
  return Object.fromEntries(MAIL_OAUTH_PROVIDERS.map((p) => [p, mailOAuthConfigured(p)])) as Record<MailOAuthProvider, boolean>;
}

/**
 * Finishes a sign-in: checks the parked flow, redeems the code, requires the mail permission and a refresh token, then writes the
 * mailbox the provider says signed in (or replaces the token of the account being reconnected). Never throws for a provider or
 * input problem; the result is the notice code to show.
 */
export async function completeMailOAuth(
  user: TenantId, provider: MailOAuthProvider, query: { state: string | null; code: string | null; error: string | null },
  fetchImpl: typeof fetch = fetch, now = Date.now(),
): Promise<OAuthNotice> {
  const flow = query.state ? flows.get(query.state) : undefined;
  // A foreign or wrong-provider state is left parked: it is not this caller's to consume.
  if (!flow || flow.user !== user || flow.provider !== provider || flow.expiresAt <= now) return "expired";
  flows.delete(query.state!);

  if (query.error) return query.error === "access_denied" ? "denied" : "failed";
  if (!query.code) return "failed";
  const client = clientFor(provider);
  if (!client) return "not_configured";

  try {
    const tokens = await exchangeCode(provider, client, { code: query.code, redirectUri: flow.redirectUri, verifier: flow.verifier }, fetchImpl, now);
    // Google's consent screen lets the person untick single permissions. An answer without a scope list means "as requested" (RFC 6749 5.1).
    if (tokens.scope.length > 0 && !grantsMail(provider, tokens.scope)) return "scope";
    const address = idTokenAddress(tokens.idToken);
    if (!tokens.refreshToken || !address) return "failed";

    if (flow.intent.kind === "reconnect") {
      try {
        await reconnectOAuthEmailAccount(user, flow.intent.accountId, provider, address, tokens.refreshToken);
      } catch (err) {
        if (err instanceof OAuthIdentityMismatch) return "mismatch";
        if (err instanceof EmailAccountError) return "not_found";
        throw err;
      }
      return "reconnected";
    }

    const { fields } = flow.intent;
    try {
      await createOAuthEmailAccount(user, {
        ...fields, label: fields.label || address, provider, host: MAIL_OAUTH[provider].host, user: address, refreshToken: tokens.refreshToken,
      });
    } catch (err) {
      if (err instanceof EmailAccountError) return "duplicate";
      throw err;
    }
    return "connected";
  } catch (err) {
    // Provider errors carry only its error code and a one-line description (`mail-oauth.ts`); anything else is logged by name alone.
    const known = err instanceof OAuthGrantError || err instanceof OAuthRequestError;
    console.error(`[MailOAuth] ${provider} sign-in failed: ${known ? err.message : err instanceof Error ? err.name : "error"}`);
    return "failed";
  }
}

/** Test seam. */
export function clearMailOAuthFlows(): void {
  flows.clear();
}
