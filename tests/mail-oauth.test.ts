// Mailbox OAuth2 without a network or a database: the pure URL, PKCE, token and ID token helpers, the per-mailbox access token
// cache with its write-backs (stubbed), and the node-imap options an OAuth mailbox gets.
import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { EmailAccount } from "../src/config/email-accounts";
import { requireTenantId } from "../src/db/tenant-id";
import { imapOptions } from "../src/ingest/imap-options";
import { accessTokenFor, mailOAuthClient, resetAccessTokenCache, type AccessTokenDeps } from "../src/ingest/mail-access-token";
import {
  buildAuthorizeUrl, exchangeCode, grantsMail, idTokenAddress, isMailOAuthProvider, OAuthGrantError, OAuthRequestError, pkcePair,
  randomState, refreshAccessToken, xoauth2String,
} from "../src/ingest/mail-oauth";

const client = { clientId: "client-id.test", clientSecret: "client-secret-value" };
const NOW = Date.parse("2026-12-21T06:30:00Z");

const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

/** A token endpoint stub that records the form it was sent. */
function tokenEndpoint(status: number, body: unknown) {
  const calls: { url: string; form: URLSearchParams }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, form: new URLSearchParams(String(init.body)) });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("authorize request", () => {
  test("PKCE challenge is the S256 of the verifier, state is unique", () => {
    const { verifier, challenge } = pkcePair();
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(randomState()).not.toBe(randomState());
  });

  test("Google asks for offline access, the account picker, a fresh consent and the full mail scope", () => {
    const url = new URL(buildAuthorizeUrl("google", { clientId: "c", redirectUri: "https://pidra.test/cb", state: "s", challenge: "ch", loginHint: "jane@gmail.com" }));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const q = url.searchParams;
    expect(q.get("response_type")).toBe("code");
    expect(q.get("client_id")).toBe("c");
    expect(q.get("redirect_uri")).toBe("https://pidra.test/cb");
    expect(q.get("state")).toBe("s");
    expect(q.get("code_challenge")).toBe("ch");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("access_type")).toBe("offline");
    expect(q.get("prompt")).toBe("select_account consent");
    expect(q.get("login_hint")).toBe("jane@gmail.com");
    expect(q.get("scope")!.split(" ")).toEqual(["openid", "email", "https://mail.google.com/"]);
  });

  test("Microsoft uses the common authority and asks for a refresh token through offline_access", () => {
    const url = new URL(buildAuthorizeUrl("microsoft", { clientId: "c", redirectUri: "https://pidra.test/cb", state: "s", challenge: "ch" }));
    expect(url.origin + url.pathname).toBe("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
    expect(url.searchParams.get("scope")!.split(" ")).toEqual(["openid", "email", "offline_access", "https://outlook.office.com/IMAP.AccessAsUser.All"]);
    expect(url.searchParams.has("access_type")).toBe(false);
    expect(url.searchParams.has("login_hint")).toBe(false);
  });

  test("only the two known providers are accepted", () => {
    expect(["google", "microsoft"].every(isMailOAuthProvider)).toBe(true);
    for (const bad of ["yahoo", "", null, undefined, "Google", "__proto__"]) expect(isMailOAuthProvider(bad)).toBe(false);
  });
});

describe("token endpoint", () => {
  test("a code exchange sends the verifier and secret and reads tokens, scopes and expiry", async () => {
    const { fetchImpl, calls } = tokenEndpoint(200, {
      access_token: "at", refresh_token: "rt", expires_in: 3599, id_token: "idt", scope: "openid email https://mail.google.com/",
    });
    const tokens = await exchangeCode("google", client, { code: "the-code", redirectUri: "https://pidra.test/cb", verifier: "ver" }, fetchImpl, NOW);
    expect(calls[0].url).toBe("https://oauth2.googleapis.com/token");
    expect(Object.fromEntries(calls[0].form)).toEqual({
      client_id: "client-id.test", client_secret: "client-secret-value", grant_type: "authorization_code",
      code: "the-code", redirect_uri: "https://pidra.test/cb", code_verifier: "ver",
    });
    expect(tokens).toEqual({
      accessToken: "at", refreshToken: "rt", expiresAt: NOW + 3599000, idToken: "idt", scope: ["openid", "email", "https://mail.google.com/"],
    });
  });

  test("a refresh without a rotated token returns none, and a missing lifetime defaults to an hour", async () => {
    const { fetchImpl, calls } = tokenEndpoint(200, { access_token: "at2" });
    const tokens = await refreshAccessToken("microsoft", client, "old-rt", fetchImpl, NOW);
    expect(calls[0].url).toBe("https://login.microsoftonline.com/common/oauth2/v2.0/token");
    expect(calls[0].form.get("grant_type")).toBe("refresh_token");
    expect(calls[0].form.get("refresh_token")).toBe("old-rt");
    expect(tokens.refreshToken).toBeUndefined();
    expect(tokens.expiresAt).toBe(NOW + 3600000);
  });

  test("a revoked or expired grant is a grant error carrying the provider's code, never the secrets", async () => {
    for (const code of ["invalid_grant", "interaction_required", "consent_required"]) {
      const { fetchImpl } = tokenEndpoint(400, { error: code, error_description: "Token has been expired or revoked.\r\nTrace ID: abc" });
      const err = await refreshAccessToken("google", client, "secret-refresh-token", fetchImpl).catch((e) => e);
      expect(err).toBeInstanceOf(OAuthGrantError);
      expect(err.code).toBe(code);
      expect(err.message).toContain("Token has been expired or revoked.");
      expect(err.message).not.toContain("Trace ID");
      expect(err.message).not.toContain("secret-refresh-token");
      expect(err.message).not.toContain(client.clientSecret);
    }
  });

  test("a bad client secret, a server error and an unreachable provider say nothing about the grant", async () => {
    const bad = await refreshAccessToken("microsoft", client, "rt", tokenEndpoint(401, { error: "invalid_client" }).fetchImpl).catch((e) => e);
    expect(bad).toBeInstanceOf(OAuthRequestError);
    expect(bad).not.toBeInstanceOf(OAuthGrantError);
    const down = await refreshAccessToken("google", client, "rt", tokenEndpoint(503, "<html>down</html>").fetchImpl).catch((e) => e);
    expect(down).toBeInstanceOf(OAuthRequestError);
    expect(down.message).toContain("http_503");
    const offline = await refreshAccessToken("google", client, "rt", (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch).catch((e) => e);
    expect(offline).toBeInstanceOf(OAuthRequestError);
    const empty = await refreshAccessToken("google", client, "rt", tokenEndpoint(200, {}).fetchImpl).catch((e) => e);
    expect(empty).toBeInstanceOf(OAuthRequestError);
  });
});

describe("what a sign-in granted", () => {
  test("the mail scope must be among the granted ones, whatever its case", () => {
    expect(grantsMail("google", ["openid", "email", "https://mail.google.com/"])).toBe(true);
    expect(grantsMail("google", ["openid", "email"])).toBe(false);
    expect(grantsMail("microsoft", ["https://outlook.office.com/imap.accessasuser.all", "openid"])).toBe(true);
    expect(grantsMail("microsoft", ["User.Read"])).toBe(false);
  });

  test("the mailbox address comes from the ID token, lowercased, with Microsoft's sign-in name as the fallback", () => {
    expect(idTokenAddress(jwt({ email: "Jane.Doe@Gmail.com", email_verified: true }))).toBe("jane.doe@gmail.com");
    expect(idTokenAddress(jwt({ preferred_username: "jane@contoso.test" }))).toBe("jane@contoso.test");
    expect(idTokenAddress(jwt({ email: "not an address", preferred_username: "jane@contoso.test" }))).toBe("jane@contoso.test");
    expect(idTokenAddress(jwt({ sub: "123" }))).toBeNull();
    expect(idTokenAddress("garbage")).toBeNull();
    expect(idTokenAddress(undefined)).toBeNull();
  });

  test("the XOAUTH2 string is the SASL initial response node-imap expects", () => {
    const decoded = Buffer.from(xoauth2String("jane@gmail.com", "ya29.token"), "base64").toString("utf8");
    expect(decoded).toBe("user=jane@gmail.com\x01auth=Bearer ya29.token\x01\x01");
  });
});

const user = requireTenantId("00000000-0000-4000-8000-0000000000b1");

function oauthAccount(over: Partial<NonNullable<EmailAccount["oauth"]>> = {}): EmailAccount {
  return {
    label: "Work", host: "imap.gmail.com", user: "jane@gmail.com", password: "", folder: "INBOX", kind: "personal", customInstructions: null,
    oauth: { provider: "google", refreshToken: "rt-1", userId: user, accountId: "acc-1", failed: false, ...over },
  };
}

describe("access token per mailbox", () => {
  let now = NOW;
  let refreshes: string[];
  let writes: string[];
  let next: () => Promise<{ accessToken: string; refreshToken?: string; expiresAt: number; scope: string[] }>;
  const deps: AccessTokenDeps = {
    client: () => client,
    refresh: async (_p, _c, refreshToken) => { refreshes.push(refreshToken); return next(); },
    working: async (_u, id, rotated) => { writes.push(`working:${id}:${rotated ?? "-"}`); },
    failed: async (_u, id, code) => { writes.push(`failed:${id}:${code}`); },
    now: () => now,
  };

  beforeEach(() => {
    resetAccessTokenCache();
    now = NOW;
    refreshes = [];
    writes = [];
    next = async () => ({ accessToken: "at-1", expiresAt: now + 3600000, scope: [] });
  });

  test("one refresh serves later calls until shortly before expiry", async () => {
    const account = oauthAccount();
    expect(await accessTokenFor(account, deps)).toBe("at-1");
    expect(await accessTokenFor(account, deps)).toBe("at-1");
    now += 3600000 - 60000; // a minute left: inside the leeway, so it refreshes
    next = async () => ({ accessToken: "at-2", expiresAt: now + 3600000, scope: [] });
    expect(await accessTokenFor(account, deps)).toBe("at-2");
    expect(refreshes).toEqual(["rt-1", "rt-1"]);
    expect(writes).toEqual([]);
  });

  test("concurrent callers for one mailbox share a single refresh; another mailbox has its own", async () => {
    const [a, b] = await Promise.all([accessTokenFor(oauthAccount(), deps), accessTokenFor(oauthAccount(), deps)]);
    expect(a).toBe(b);
    expect(refreshes.length).toBe(1);
    await accessTokenFor(oauthAccount({ accountId: "acc-2" }), deps);
    expect(refreshes.length).toBe(2);
  });

  test("a rotated refresh token is written back, an unchanged one is not", async () => {
    next = async () => ({ accessToken: "at", refreshToken: "rt-2", expiresAt: now + 3600000, scope: [] });
    await accessTokenFor(oauthAccount(), deps);
    expect(writes).toEqual(["working:acc-1:rt-2"]);

    resetAccessTokenCache();
    writes = [];
    next = async () => ({ accessToken: "at", refreshToken: "rt-1", expiresAt: now + 3600000, scope: [] });
    await accessTokenFor(oauthAccount(), deps);
    expect(writes).toEqual([]);
  });

  test("a grant marked dead is cleared by the first refresh that works", async () => {
    await accessTokenFor(oauthAccount({ failed: true }), deps);
    expect(writes).toEqual(["working:acc-1:-"]);
  });

  test("a failed write-back does not fail the connection", async () => {
    next = async () => ({ accessToken: "at", refreshToken: "rt-2", expiresAt: now + 3600000, scope: [] });
    const failing = { ...deps, working: async () => { throw new Error("db down"); } };
    expect(await accessTokenFor(oauthAccount(), failing)).toBe("at");
  });

  test("a revoked grant is recorded and reported as a reconnect message without the token", async () => {
    next = async () => { throw new OAuthGrantError("invalid_grant", "Google refused the request (invalid_grant)"); };
    const err = await accessTokenFor(oauthAccount(), deps).catch((e) => e as Error);
    expect(err.message).toBe("Google no longer lets PIDRA read jane@gmail.com (invalid_grant). Reconnect it on /settings/email-accounts.");
    expect(err.message).not.toContain("rt-1");
    expect(writes).toEqual(["failed:acc-1:invalid_grant"]);
  });

  test("a provider outage or a bad client secret is rethrown and never marks the grant dead", async () => {
    next = async () => { throw new OAuthRequestError("Google refused the request (invalid_client)"); };
    const err = await accessTokenFor(oauthAccount(), deps).catch((e) => e as Error);
    expect(err).toBeInstanceOf(OAuthRequestError);
    expect(writes).toEqual([]);
    // The failed attempt is not cached: the next call tries again.
    next = async () => ({ accessToken: "at-ok", expiresAt: now + 3600000, scope: [] });
    expect(await accessTokenFor(oauthAccount(), deps)).toBe("at-ok");
  });

  test("a password mailbox has no access token", async () => {
    const password: EmailAccount = { ...oauthAccount(), password: "pw", oauth: undefined };
    await expect(accessTokenFor(password, deps)).rejects.toThrow("signs in with a password");
  });

  test("the app credentials come from MAIL_<PROVIDER>_CLIENT_ID and _SECRET, and a missing one names them", () => {
    expect(mailOAuthClient("microsoft", { MAIL_MICROSOFT_CLIENT_ID: "i", MAIL_MICROSOFT_CLIENT_SECRET: "s" })).toEqual({ clientId: "i", clientSecret: "s" });
    expect(() => mailOAuthClient("google", { MAIL_GOOGLE_CLIENT_ID: "i" })).toThrow("MAIL_GOOGLE_CLIENT_ID and MAIL_GOOGLE_CLIENT_SECRET");
  });
});

describe("node-imap options", () => {
  test("an OAuth mailbox signs in with xoauth2, no password, and checks the server certificate", () => {
    const options = imapOptions(oauthAccount(), "66.102.1.108", "ya29.token");
    expect(options.xoauth2).toBe(xoauth2String("jane@gmail.com", "ya29.token"));
    expect(options.password).toBe("");
    expect(options.user).toBe("jane@gmail.com");
    // The socket goes to the checked address; the certificate is still checked against the name.
    expect(options.host).toBe("66.102.1.108");
    expect(options.tlsOptions?.servername).toBe("imap.gmail.com");
    expect(options.port).toBe(993);
    expect(options.tlsOptions?.rejectUnauthorized).toBe(true);
  });

  test("a password mailbox is unchanged", () => {
    const options = imapOptions({ ...oauthAccount(), host: "imap.example.test", password: "pw", oauth: undefined }, "9.9.9.9");
    expect(options.password).toBe("pw");
    expect(options.xoauth2).toBeUndefined();
    expect(options.tlsOptions?.rejectUnauthorized).toBe(false);
  });
});
