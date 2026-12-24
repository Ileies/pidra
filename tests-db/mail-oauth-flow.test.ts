// The mailbox sign-in flow against real SQL with the provider's token endpoint stubbed: authorize, callback, the parked
// flow's rules (single use, own account, ten minutes), every refusal, and the start and callback routes around it.
// The storage and writers are in `mail-oauth-accounts.test.ts`.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { requireTenantId } from "../src/db/tenant-id";
import { makeEvent, setPrivateEnv } from "./fixtures/dashboard";
import { addAccount, BRIDGE_OWNER_ID, superuserSql, useTestDatabase } from "./fixtures/database";
import { APP, decrypt, KEY_HEX, oauthInput, passwordInput } from "./fixtures/mail-oauth";

const database = await useTestDatabase();
const su = superuserSql(database);
process.env.CONFIG_ENCRYPTION_KEY = KEY_HEX;
setPrivateEnv({ CONFIG_ENCRYPTION_KEY: KEY_HEX, ...APP });
const owner = requireTenantId(BRIDGE_OWNER_ID);
const other = requireTenantId(crypto.randomUUID());
await addAccount(database, other, "other@example.test");
const accounts = await import("../dashboard/src/lib/server/emailAccounts");
const flow = await import("../dashboard/src/lib/server/mailOAuth");
const startRoute = await import("../dashboard/src/routes/settings/email-accounts/oauth/[provider]/start/+server");
const callbackRoute = await import("../dashboard/src/routes/settings/email-accounts/oauth/[provider]/callback/+server");
const accountPage = await import("../dashboard/src/routes/settings/email-accounts/+page.server");
const tokenState = await import("../src/config/email-oauth-state");

beforeEach(async () => {
  setPrivateEnv({ CONFIG_ENCRYPTION_KEY: KEY_HEX, ...APP });
  flow.clearMailOAuthFlows();
  await su`truncate email_accounts cascade`;
});

const stored = async () => (await su`select * from email_accounts order by created_at`) as Record<string, any>[];

/** The provider's token endpoint, stubbed: records each request and answers with `answer`. */
function provider(answer: () => { status?: number; body: object }) {
  const requests: { url: string; form: URLSearchParams }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    requests.push({ url, form: new URLSearchParams(String(init.body)) });
    const { status = 200, body } = answer();
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { fetchImpl, requests };
}
const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
const granted = (email = "jane@gmail.test", over: object = {}) => () => ({
  body: { access_token: "at", refresh_token: "refresh-from-provider", expires_in: 3600, scope: "openid email https://mail.google.com/", id_token: jwt({ email }), ...over },
});
const addFields = { label: "", folder: "Mail", kind: "news", customInstructions: "keep it short", ignore: ["noise@example.test"] };
const begin = (intent: Parameters<typeof flow.beginMailOAuth>[2] = { kind: "add", fields: addFields }, as = owner, p: "google" | "microsoft" = "google") => {
  const url = new URL(flow.beginMailOAuth(as, p, intent, "jane@gmail.test"));
  return { url, state: url.searchParams.get("state")! };
};
const finish = (state: string | null, extra: Partial<{ code: string | null; error: string | null }> = {}, fetchImpl?: typeof fetch, as = owner, p: "google" | "microsoft" = "google", now?: number) =>
  flow.completeMailOAuth(as, p, { state, code: "auth-code", error: null, ...extra }, fetchImpl, now);

describe("sign-in flow", () => {
  let logged: ReturnType<typeof spyOn>;
  beforeEach(() => { logged = spyOn(console, "error").mockImplementation(() => {}); });
  afterEach(() => logged.mockRestore());

  test("authorize, then callback: the code is redeemed with the matching PKCE verifier and the mailbox is saved", async () => {
    const { url, state } = begin();
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("client_id")).toBe("google-app-id");
    expect(url.searchParams.get("redirect_uri")).toBe("https://example.test/settings/email-accounts/oauth/google/callback");
    expect(url.searchParams.get("login_hint")).toBe("jane@gmail.test");

    const stub = provider(granted());
    expect(await finish(state, {}, stub.fetchImpl)).toBe("connected");

    const form = stub.requests[0]!.form;
    expect(form.get("code")).toBe("auth-code");
    expect(form.get("client_secret")).toBe("google-app-secret");
    expect(form.get("redirect_uri")).toBe(url.searchParams.get("redirect_uri"));
    expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(url.searchParams.get("code_challenge"));

    const [row] = await stored();
    expect(row).toMatchObject({
      label: "jane@gmail.test", account_user: "jane@gmail.test", host: "imap.gmail.com", auth_kind: "google", folder: "Mail",
      kind: "news", custom_instructions: "keep it short", ignore: ["noise@example.test"], password: null,
    });
    expect(decrypt(row!.oauth_refresh_token)).toBe("refresh-from-provider");
  });

  test("Microsoft is saved against its own host", async () => {
    const stub = provider(granted("jane@contoso.test", { scope: "openid email https://outlook.office.com/IMAP.AccessAsUser.All" }));
    const { state } = begin({ kind: "add", fields: { ...addFields, label: "Contoso" } }, owner, "microsoft");
    expect(await finish(state, {}, stub.fetchImpl, owner, "microsoft")).toBe("connected");
    expect((await stored())[0]).toMatchObject({ label: "Contoso", auth_kind: "microsoft", host: "outlook.office365.com", account_user: "jane@contoso.test" });
  });

  test("a state works once, only for its own account and provider, and only for ten minutes", async () => {
    const stub = provider(granted());
    const first = begin();
    expect(await finish(first.state, {}, stub.fetchImpl, other)).toBe("expired");
    expect(await finish(first.state, {}, stub.fetchImpl, owner, "microsoft")).toBe("expired");
    expect(stub.requests).toEqual([]);
    expect(await finish(first.state, {}, stub.fetchImpl)).toBe("connected");
    expect(await finish(first.state, {}, stub.fetchImpl)).toBe("expired");

    expect(await finish(null, {}, stub.fetchImpl)).toBe("expired");
    expect(await finish("made-up", {}, stub.fetchImpl)).toBe("expired");
    const late = begin();
    expect(await finish(late.state, {}, stub.fetchImpl, owner, "google", Date.now() + 11 * 60 * 1000)).toBe("expired");
  });

  test("a person keeps at most five sign-ins in flight; the oldest is dropped", async () => {
    const states = Array.from({ length: 6 }, () => begin().state);
    const stub = provider(granted());
    expect(await finish(states[0]!, {}, stub.fetchImpl)).toBe("expired");
    expect(await finish(states[5]!, {}, stub.fetchImpl)).toBe("connected");
  });

  test("the provider's refusal or a cancelled consent saves nothing and uses the state up", async () => {
    const stub = provider(granted());
    const denied = begin();
    expect(await finish(denied.state, { error: "access_denied", code: null }, stub.fetchImpl)).toBe("denied");
    expect(await finish(denied.state, {}, stub.fetchImpl)).toBe("expired");
    expect(await finish(begin().state, { error: "server_error", code: null }, stub.fetchImpl)).toBe("failed");
    expect(await finish(begin().state, { code: null }, stub.fetchImpl)).toBe("failed");
    expect(stub.requests).toEqual([]);
    expect(await stored()).toEqual([]);
  });

  test("a grant without the mail permission, a missing refresh token or an unnamed mailbox is refused", async () => {
    expect(await finish(begin().state, {}, provider(granted("jane@gmail.test", { scope: "openid email" })).fetchImpl)).toBe("scope");
    expect(await finish(begin().state, {}, provider(granted("jane@gmail.test", { refresh_token: undefined })).fetchImpl)).toBe("failed");
    expect(await finish(begin().state, {}, provider(() => ({ body: { access_token: "at", refresh_token: "r", scope: "https://mail.google.com/" } })).fetchImpl)).toBe("failed");
    expect(await stored()).toEqual([]);
    // A provider that sends no scope list at all granted what was asked (RFC 6749 5.1).
    expect(await finish(begin().state, {}, provider(granted("jane@gmail.test", { scope: undefined })).fetchImpl)).toBe("connected");
  });

  test("a provider error saves nothing and logs neither the code nor the app secret", async () => {
    const stub = provider(() => ({ status: 400, body: { error: "invalid_grant", error_description: "Bad code." } }));
    expect(await finish(begin().state, { code: "very-secret-code" }, stub.fetchImpl)).toBe("failed");
    expect(await stored()).toEqual([]);
    const output = logged.mock.calls.flat().join("\n");
    expect(output).toContain("invalid_grant");
    for (const secret of ["very-secret-code", "google-app-secret", "refresh"]) expect(output).not.toContain(secret);
  });

  test("the same mailbox twice is reported, not duplicated", async () => {
    const stub = provider(granted());
    expect(await finish(begin().state, {}, stub.fetchImpl)).toBe("connected");
    expect(await finish(begin().state, {}, stub.fetchImpl)).toBe("duplicate");
    expect((await stored()).length).toBe(1);
  });

  test("reconnect repairs the card it came from, and refuses a different mailbox", async () => {
    const { id } = await accounts.createOAuthEmailAccount(owner, oauthInput());
    await tokenState.recordGrantFailed(owner, id, "invalid_grant");

    expect(await finish(begin({ kind: "reconnect", accountId: id }).state, {}, provider(granted("intruder@gmail.test")).fetchImpl)).toBe("mismatch");
    expect((await stored())[0]).toMatchObject({ oauth_error: "invalid_grant" });

    expect(await finish(begin({ kind: "reconnect", accountId: id }).state, {}, provider(granted()).fetchImpl)).toBe("reconnected");
    const [row] = await stored();
    expect(row).toMatchObject({ oauth_error: null });
    expect(decrypt(row!.oauth_refresh_token)).toBe("refresh-from-provider");

    expect(await finish(begin({ kind: "reconnect", accountId: crypto.randomUUID() }).state, {}, provider(granted()).fetchImpl)).toBe("not_found");
  });

  test("without the app's credentials there is no sign-in", async () => {
    setPrivateEnv({ MAIL_GOOGLE_CLIENT_SECRET: undefined });
    expect(flow.mailOAuthConfigured("google")).toBe(false);
    expect(flow.mailOAuthConfigured("microsoft")).toBe(true);
    expect(() => begin()).toThrow(flow.MailOAuthNotConfigured);
    expect(flow.mailOAuthAvailability()).toEqual({ google: false, microsoft: true });
  });

  test("notice codes map to a message and anything else to none", () => {
    expect(flow.oauthNotice("connected")).toMatchObject({ ok: true });
    expect(flow.oauthNotice("denied")).toMatchObject({ ok: false });
    for (const bad of [null, "", "nope", "constructor", "__proto__"]) expect(flow.oauthNotice(bad)).toBeNull();
  });
});

/** SvelteKit's `redirect()` and `error()` throw; the route's answer is what was thrown. */
const thrown = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (err) { return err as any; } throw new Error("expected the handler to redirect or error"); };
const as = (user: string) => ({ id: "s", user });
const post = (provider: string, fields: Record<string, string>, user: string = owner) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  return makeEvent({ body: data, params: { provider }, session: as(user) }) as any;
};

describe("routes", () => {
  test("start: an unknown provider is a 404, a missing app is a notice, a good request goes to the provider", async () => {
    expect((await thrown(() => startRoute.POST(post("yahoo", { address: "a@yahoo.test" })))).status).toBe(404);

    const ok = await thrown(() => startRoute.POST(post("google", { address: "Jane@Gmail.test", label: "Mine", folder: "INBOX", kind: "news", ignore: "a@b.test, c@d.test" })));
    expect(ok.status).toBe(303);
    const target = new URL(ok.location);
    expect(target.origin).toBe("https://accounts.google.com");
    expect(target.searchParams.get("login_hint")).toBe("Jane@gmail.test");

    expect((await thrown(() => startRoute.POST(post("google", { address: "not an address" })))).location).toBe("/settings/email-accounts?oauth=failed");

    expect((await thrown(() => startRoute.POST(post("google", { address: "jane@gmail.test", kind: "vip" })))).location).toBe("/settings/email-accounts?oauth=failed");

    setPrivateEnv({ MAIL_GOOGLE_CLIENT_ID: undefined });
    expect((await thrown(() => startRoute.POST(post("google", { address: "jane@gmail.test", kind: "personal" })))).location).toBe("/settings/email-accounts?oauth=not_configured");
  });

  test("start: Reconnect works for the person's own OAuth mailbox of that provider only", async () => {
    const { id } = await accounts.createOAuthEmailAccount(owner, oauthInput());
    const plain = await accounts.createEmailAccount(owner, passwordInput());
    const ok = await thrown(() => startRoute.POST(post("google", { reconnect: id })));
    expect(new URL(ok.location).searchParams.get("login_hint")).toBe("jane@gmail.test");
    for (const refused of [post("microsoft", { reconnect: id }), post("google", { reconnect: plain.id }), post("google", { reconnect: "not-a-uuid" }), post("google", { reconnect: id }, other)]) {
      expect((await thrown(() => startRoute.POST(refused))).location).toBe("/settings/email-accounts?oauth=not_found");
    }
  });

  test("callback: always lands back on the accounts page with a code, never the provider's code or state", async () => {
    const get = (provider: string, query: string, user: string = owner) => makeEvent({ method: "GET", path: `/x?${query}`, params: { provider }, session: as(user) }) as any;
    expect((await thrown(() => callbackRoute.GET(get("yahoo", "")))).status).toBe(404);
    expect((await thrown(() => callbackRoute.GET(get("google", "state=nope&code=c")))).location).toBe("/settings/email-accounts?oauth=expired");

    const started = begin().state;
    const realFetch = globalThis.fetch;
    globalThis.fetch = provider(granted()).fetchImpl;
    try {
      const done = await thrown(() => callbackRoute.GET(get("google", `state=${started}&code=c`)));
      expect(done).toMatchObject({ status: 303, location: "/settings/email-accounts?oauth=connected" });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect((await stored()).length).toBe(1);
  });

  // The lookup action itself is not run here: it reads the provider configs through `import.meta.glob`, which only Vite has.
  test("the page turns the callback's code into a notice", async () => {
    const load = (await accountPage.load(makeEvent({ method: "GET", path: "/settings/email-accounts?oauth=connected", session: as(owner) }) as any)) as any;
    expect(load.oauthNotice).toMatchObject({ code: "connected", ok: true });
    expect(((await accountPage.load(makeEvent({ method: "GET", session: as(owner) }) as any)) as any).oauthNotice).toBeNull();
  });
});
