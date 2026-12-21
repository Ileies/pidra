// A fresh OAuth2 access token for one mailbox, before every IMAP connection of the pipeline and the Context Builder.
// Holds a per-process token cache; persists a rotated refresh token and marks a revoked grant (see ../config/email-oauth-state.ts).
import type { EmailAccount, EmailAccountOAuth } from "../config/email-accounts";
import { recordGrantFailed, recordGrantWorking } from "../config/email-oauth-state";
import {
  MAIL_OAUTH, OAuthGrantError, refreshAccessToken, type MailOAuthClient, type MailOAuthProvider, type TokenSet,
} from "./mail-oauth";

/** Refresh this long before the provider's expiry so a slow harvest never presents a token that dies mid-fetch. */
const LEEWAY_MS = 120000;

/** This server's registered app for the provider; throws a message that names the missing variables. */
export function mailOAuthClient(provider: MailOAuthProvider, env: Record<string, string | undefined> = process.env): MailOAuthClient {
  const prefix = `MAIL_${provider.toUpperCase()}`;
  const clientId = env[`${prefix}_CLIENT_ID`], clientSecret = env[`${prefix}_CLIENT_SECRET`];
  if (!clientId || !clientSecret) {
    throw new Error(`${MAIL_OAUTH[provider].name} mail sign-in is not configured on this server (set ${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET)`);
  }
  return { clientId, clientSecret };
}

export interface AccessTokenDeps {
  client: (provider: MailOAuthProvider) => MailOAuthClient;
  refresh: (provider: MailOAuthProvider, client: MailOAuthClient, refreshToken: string) => Promise<TokenSet>;
  working: typeof recordGrantWorking;
  failed: typeof recordGrantFailed;
  now: () => number;
}

const defaults: AccessTokenDeps = {
  client: (provider) => mailOAuthClient(provider),
  refresh: (provider, client, refreshToken) => refreshAccessToken(provider, client, refreshToken),
  working: recordGrantWorking,
  failed: recordGrantFailed,
  now: Date.now,
};

const cache = new Map<string, { token: string; expiresAt: number }>();
const inflight = new Map<string, Promise<string>>();

/** Test seam: forget every cached token and refresh in flight. */
export function resetAccessTokenCache(): void {
  cache.clear();
  inflight.clear();
}

async function refreshFor(oauth: EmailAccountOAuth, label: string, deps: AccessTokenDeps): Promise<string> {
  const key = `${oauth.userId}:${oauth.accountId}`;
  let tokens: TokenSet;
  try {
    tokens = await deps.refresh(oauth.provider, deps.client(oauth.provider), oauth.refreshToken);
  } catch (err) {
    if (err instanceof OAuthGrantError) {
      await deps.failed(oauth.userId, oauth.accountId, err.code).catch((e) => console.warn(`[Ingest/IMAP] could not record the dead grant of ${label}: ${(e as Error).name}`));
      throw new Error(
        `${MAIL_OAUTH[oauth.provider].name} no longer lets PIDRA read ${label} (${err.code}). Reconnect it on /settings/email-accounts.`,
      );
    }
    throw err;
  }

  const rotated = tokens.refreshToken && tokens.refreshToken !== oauth.refreshToken ? tokens.refreshToken : undefined;
  if (rotated || oauth.failed) {
    // The access token is already good: a failed write-back is logged and the next run simply refreshes again.
    await deps.working(oauth.userId, oauth.accountId, rotated)
      .catch((e) => console.warn(`[Ingest/IMAP] could not store the refreshed grant of ${label}: ${(e as Error).name}`));
  }
  cache.set(key, { token: tokens.accessToken, expiresAt: tokens.expiresAt });
  return tokens.accessToken;
}

/**
 * The access token for an OAuth mailbox, refreshed when the cached one is within `LEEWAY_MS` of expiry. Concurrent callers for one
 * mailbox share a single refresh. Throws a message fit for the run's failure list when the grant was revoked or expired.
 */
export function accessTokenFor(account: EmailAccount, deps: AccessTokenDeps = defaults): Promise<string> {
  const oauth = account.oauth;
  if (!oauth) return Promise.reject(new Error(`${account.user} signs in with a password, not OAuth`));
  const key = `${oauth.userId}:${oauth.accountId}`;
  const hit = cache.get(key);
  if (hit && hit.expiresAt - deps.now() > LEEWAY_MS) return Promise.resolve(hit.token);
  const pending = inflight.get(key);
  if (pending) return pending;
  const started = refreshFor(oauth, account.user, deps).finally(() => inflight.delete(key));
  inflight.set(key, started);
  return started;
}
