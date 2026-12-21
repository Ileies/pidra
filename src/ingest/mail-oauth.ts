// OAuth2 for mailbox sign-in (Google, Microsoft): authorize URL, PKCE, token endpoint calls, ID token identity and the XOAUTH2 string.
// Pure (fetch and node:crypto only, no DB, no env) because the dashboard imports it for the code exchange and the pipeline for refreshes.
import { createHash, randomBytes } from "node:crypto";

export const MAIL_OAUTH_PROVIDERS = ["google", "microsoft"] as const;
export type MailOAuthProvider = (typeof MAIL_OAUTH_PROVIDERS)[number];

export function isMailOAuthProvider(value: unknown): value is MailOAuthProvider {
  return typeof value === "string" && (MAIL_OAUTH_PROVIDERS as readonly string[]).includes(value);
}

interface ProviderSpec {
  /** Shown to the person in messages. */
  name: string;
  /** The IMAP host the access token is valid for (port 993, `src/ingest/imap-client.ts`). */
  host: string;
  authorizeUrl: string;
  tokenUrl: string;
  /** The scope that grants IMAP access. A grant whose answer lacks it is refused: Google's consent screen lets the person untick it. */
  mailScope: string;
  /** Requested in full; the mail scope plus what is needed to learn which mailbox signed in. */
  scopes: readonly string[];
  /** Added to the authorize request: asks for a refresh token and the account picker. */
  authorizeParams: Readonly<Record<string, string>>;
}

export const MAIL_OAUTH: Readonly<Record<MailOAuthProvider, ProviderSpec>> = {
  google: {
    name: "Google",
    host: "imap.gmail.com",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    mailScope: "https://mail.google.com/",
    scopes: ["openid", "email", "https://mail.google.com/"],
    // `consent` makes Google issue a refresh token again on a reconnect, not only on the first grant.
    authorizeParams: { access_type: "offline", prompt: "select_account consent" },
  },
  microsoft: {
    name: "Microsoft",
    host: "outlook.office365.com",
    // `common` accepts personal accounts (outlook.com, hotmail.com) and work or school accounts alike.
    authorizeUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    mailScope: "https://outlook.office.com/IMAP.AccessAsUser.All",
    scopes: ["openid", "email", "offline_access", "https://outlook.office.com/IMAP.AccessAsUser.All"],
    authorizeParams: { prompt: "select_account" },
  },
};

export interface MailOAuthClient {
  clientId: string;
  clientSecret: string;
}

/** The provider's token endpoint refused the grant itself (revoked, expired, consent withdrawn): only a new sign-in helps. `code` is the provider's error code. */
export class OAuthGrantError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** Anything else that went wrong talking to the provider (network, 5xx, a bad client secret): says nothing about the grant. */
export class OAuthRequestError extends Error {}

/** Error codes of the token endpoint that mean the refresh token is no longer usable. `invalid_client` is not one: it is our own secret. */
const GRANT_ERRORS = new Set(["invalid_grant", "interaction_required", "consent_required", "login_required"]);

const REQUEST_TIMEOUT_MS = 15000;

const base64url = (buf: Buffer) => buf.toString("base64url");

/** A fresh `state` value: 256 random bits, single use. */
export function randomState(): string {
  return base64url(randomBytes(32));
}

/** PKCE (RFC 7636) S256 pair. The verifier stays on the server; only the challenge goes to the provider. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: base64url(createHash("sha256").update(verifier).digest()) };
}

export function buildAuthorizeUrl(
  provider: MailOAuthProvider,
  p: { clientId: string; redirectUri: string; state: string; challenge: string; loginHint?: string },
): string {
  const spec = MAIL_OAUTH[provider];
  const url = new URL(spec.authorizeUrl);
  const params: Record<string, string> = {
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    response_type: "code",
    scope: spec.scopes.join(" "),
    state: p.state,
    code_challenge: p.challenge,
    code_challenge_method: "S256",
    ...spec.authorizeParams,
  };
  if (p.loginHint) params.login_hint = p.loginHint;
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

export interface TokenSet {
  accessToken: string;
  /** Absent on a refresh that did not rotate it. Google never rotates, Microsoft does. */
  refreshToken?: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** The scopes the provider says were granted. */
  scope: string[];
  idToken?: string;
}

type Fetch = typeof fetch;

/** First line of the provider's description, capped: it can carry a trace id on later lines, never a secret. */
function describe(body: Record<string, unknown>): string {
  const text = typeof body.error_description === "string" ? body.error_description.split(/\r?\n/)[0] : "";
  return text.slice(0, 200);
}

async function tokenRequest(
  provider: MailOAuthProvider, client: MailOAuthClient, params: Record<string, string>, fetchImpl: Fetch, now: number,
): Promise<TokenSet> {
  const spec = MAIL_OAUTH[provider];
  let res: Response;
  try {
    res = await fetchImpl(spec.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, ...params }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new OAuthRequestError(`${spec.name} sign-in service unreachable (${err instanceof Error ? err.name : "error"})`);
  }

  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await res.json();
    if (typeof parsed === "object" && parsed !== null) body = parsed as Record<string, unknown>;
  } catch { /* an unreadable body is reported by status below */ }

  if (!res.ok) {
    const code = typeof body.error === "string" && /^[a-z_]{1,64}$/.test(body.error) ? body.error : `http_${res.status}`;
    const detail = describe(body);
    const message = `${spec.name} refused the request (${code}${detail ? `: ${detail}` : ""})`;
    throw GRANT_ERRORS.has(code) ? new OAuthGrantError(code, message) : new OAuthRequestError(message);
  }
  if (typeof body.access_token !== "string" || !body.access_token) {
    throw new OAuthRequestError(`${spec.name} answered without an access token`);
  }
  const lifetime = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 3600;
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : undefined,
    expiresAt: now + lifetime * 1000,
    scope: typeof body.scope === "string" ? body.scope.split(/\s+/).filter(Boolean) : [],
    idToken: typeof body.id_token === "string" ? body.id_token : undefined,
  };
}

/** Trades the authorization code (with the PKCE verifier) for tokens. */
export function exchangeCode(
  provider: MailOAuthProvider, client: MailOAuthClient, p: { code: string; redirectUri: string; verifier: string },
  fetchImpl: Fetch = fetch, now = Date.now(),
): Promise<TokenSet> {
  return tokenRequest(provider, client, {
    grant_type: "authorization_code", code: p.code, redirect_uri: p.redirectUri, code_verifier: p.verifier,
  }, fetchImpl, now);
}

/** A fresh access token from a stored refresh token. Throws `OAuthGrantError` when the grant is gone. */
export function refreshAccessToken(
  provider: MailOAuthProvider, client: MailOAuthClient, refreshToken: string, fetchImpl: Fetch = fetch, now = Date.now(),
): Promise<TokenSet> {
  return tokenRequest(provider, client, { grant_type: "refresh_token", refresh_token: refreshToken }, fetchImpl, now);
}

/** True when the granted scopes include IMAP access (case-insensitive: Microsoft capitalises it differently across tenants). */
export function grantsMail(provider: MailOAuthProvider, scope: readonly string[]): boolean {
  const wanted = MAIL_OAUTH[provider].mailScope.toLowerCase();
  return scope.some((s) => s.toLowerCase() === wanted);
}

/**
 * The mailbox address a sign-in was for, from the ID token. The token comes straight from the provider's token endpoint over TLS
 * in the confidential-client exchange, so its signature is not re-verified (OIDC Core 3.1.3.7). Null when it names no address.
 */
export function idTokenAddress(idToken: string | undefined): string | null {
  const payload = idToken?.split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    // Microsoft omits `email` for some accounts; its `preferred_username` is then the sign-in name, which is the mailbox address.
    for (const claim of [claims.email, claims.preferred_username]) {
      if (typeof claim === "string" && /^[^\s@]+@[^\s@]+$/.test(claim)) return claim.toLowerCase();
    }
  } catch { /* not a JWT */ }
  return null;
}

/** The base64 SASL string node-imap takes as `xoauth2`: `user=<address>^Aauth=Bearer <token>^A^A`. */
export function xoauth2String(user: string, accessToken: string): string {
  return Buffer.from(`user=${user}\x01auth=Bearer ${accessToken}\x01\x01`, "utf8").toString("base64");
}
