// Mailbox OAuth2 storage against real SQL: the credential checks on `email_accounts`, the dashboard writer and the
// pipeline's token-state writer, and `loadEmailAccounts` handing the pipeline a decrypted refresh token.
// The sign-in flow and its routes are in `mail-oauth-flow.test.ts`.
import { beforeEach, describe, expect, test } from "bun:test";
import { requireTenantId } from "../src/db/tenant-id";
import { setPrivateEnv } from "./fixtures/dashboard";
import { addAccount, BRIDGE_OWNER_ID, superuserSql, useTestDatabase } from "./fixtures/database";
import { APP, decrypt, KEY_HEX, oauthInput, passwordInput, rejects } from "./fixtures/mail-oauth";

const database = await useTestDatabase();
const su = superuserSql(database);
process.env.CONFIG_ENCRYPTION_KEY = KEY_HEX;
setPrivateEnv({ CONFIG_ENCRYPTION_KEY: KEY_HEX, ...APP });
const owner = requireTenantId(BRIDGE_OWNER_ID);
const other = requireTenantId(crypto.randomUUID());
await addAccount(database, other, "other@example.test");
const accounts = await import("../dashboard/src/lib/server/emailAccounts");
const { loadEmailAccounts } = await import("../src/config/email-accounts");
const tokenState = await import("../src/config/email-oauth-state");

beforeEach(async () => {
  await su`truncate email_accounts cascade`;
});

const stored = async () => (await su`select * from email_accounts order by created_at`) as Record<string, any>[];

describe("the table's credential checks", () => {
  const cases: [string, () => Promise<unknown>][] = [
    ["a password mailbox that also holds a token", () => su`insert into email_accounts (user_id, label, host, account_user, password, oauth_refresh_token) values (${owner}, 'a', 'h', 'u', 'pw', 'tok')`],
    ["an OAuth mailbox that also holds a password", () => su`insert into email_accounts (user_id, label, host, account_user, password, auth_kind, oauth_refresh_token) values (${owner}, 'a', 'h', 'u', 'pw', 'google', 'tok')`],
    ["an OAuth mailbox without a token", () => su`insert into email_accounts (user_id, label, host, account_user, auth_kind) values (${owner}, 'a', 'h', 'u', 'google')`],
    ["a password mailbox without a password", () => su`insert into email_accounts (user_id, label, host, account_user) values (${owner}, 'a', 'h', 'u')`],
    ["an unknown sign-in kind", () => su`insert into email_accounts (user_id, label, host, account_user, auth_kind, oauth_refresh_token) values (${owner}, 'a', 'h', 'u', 'yahoo', 'tok')`],
    ["an error on a password mailbox", () => su`insert into email_accounts (user_id, label, host, account_user, password, oauth_error, oauth_error_at) values (${owner}, 'a', 'h', 'u', 'pw', 'invalid_grant', now())`],
    ["an error code that is not a code", () => su`insert into email_accounts (user_id, label, host, account_user, auth_kind, oauth_refresh_token, oauth_error, oauth_error_at) values (${owner}, 'a', 'h', 'u', 'google', 'tok', 'Bad Value!', now())`],
    ["an error without its time", () => su`insert into email_accounts (user_id, label, host, account_user, auth_kind, oauth_refresh_token, oauth_error) values (${owner}, 'a', 'h', 'u', 'google', 'tok', 'invalid_grant')`],
  ];
  for (const [name, insert] of cases) {
    test(`refuses ${name}`, async () => {
      const err = await rejects(async () => { await insert(); });
      expect(String(err.message) + String((err as any).code)).toMatch(/check|23514|23502|violates/i);
      expect(await stored()).toEqual([]);
    });
  }
});

describe("dashboard writer", () => {
  test("an OAuth mailbox stores no password and the refresh token as ciphertext, never in the clear", async () => {
    const { id } = await accounts.createOAuthEmailAccount(owner, oauthInput());
    const [row] = await stored();
    expect(row).toMatchObject({ id, auth_kind: "google", password: null, folder: "INBOX", host: "imap.gmail.com", account_user: "jane@gmail.test" });
    expect(row!.oauth_refresh_token).not.toContain("refresh-secret");
    expect(decrypt(row!.oauth_refresh_token)).toBe("refresh-secret");
  });

  test("the list names the sign-in kind and failure but never a secret", async () => {
    await accounts.createOAuthEmailAccount(owner, oauthInput());
    await accounts.createEmailAccount(owner, passwordInput());
    const list = await accounts.listEmailAccounts(owner);
    expect(list.map((a) => [a.authKind, a.oauthError])).toEqual([["google", null], ["password", null]]);
    const json = JSON.stringify(list);
    for (const secret of ["refresh-secret", "hunter2-secret", "oauth_refresh_token", "oauthRefreshToken"]) expect(json).not.toContain(secret);
    const [oauthRow, passwordRow] = await stored();
    expect(json).not.toContain(oauthRow!.oauth_refresh_token);
    expect(json).not.toContain(passwordRow!.password);
  });

  test("editing an OAuth mailbox changes its handling but never its host, login or secret", async () => {
    const { id } = await accounts.createOAuthEmailAccount(owner, oauthInput());
    const before = (await stored())[0]!;
    await accounts.updateEmailAccount(owner, id, { label: "Renamed", host: "imap.evil.test", user: "someone-else@evil.test", password: "sneaky", folder: "Newsletters", isNewsAccount: true, customInstructions: "x", ignore: ["a@b.test"] });
    const [row] = await stored();
    expect(row).toMatchObject({ label: "Renamed", folder: "Newsletters", is_news_account: true, host: "imap.gmail.com", account_user: "jane@gmail.test", password: null, auth_kind: "google" });
    expect(row!.oauth_refresh_token).toBe(before.oauth_refresh_token);
  });

  test("a password mailbox edits exactly as before", async () => {
    const { id } = await accounts.createEmailAccount(owner, passwordInput());
    await accounts.updateEmailAccount(owner, id, passwordInput({ host: "imap.new.test", user: "new@example.test", password: "new-password" }));
    const [row] = await stored();
    expect(row).toMatchObject({ host: "imap.new.test", account_user: "new@example.test", auth_kind: "password", oauth_refresh_token: null });
    expect(decrypt(row!.password)).toBe("new-password");
  });

  test("the same mailbox cannot be connected twice", async () => {
    await accounts.createOAuthEmailAccount(owner, oauthInput());
    expect(await rejects(() => accounts.createOAuthEmailAccount(owner, oauthInput({ label: "Again" })))).toBeInstanceOf(accounts.EmailAccountError);
  });

  test("reconnecting replaces the token and clears the failure, only for the same mailbox, provider and account", async () => {
    const { id } = await accounts.createOAuthEmailAccount(owner, oauthInput());
    await tokenState.recordGrantFailed(owner, id, "invalid_grant");

    expect(await rejects(() => accounts.reconnectOAuthEmailAccount(owner, id, "google", "someone-else@gmail.test", "t"))).toBeInstanceOf(accounts.OAuthIdentityMismatch);
    expect(await rejects(() => accounts.reconnectOAuthEmailAccount(owner, id, "microsoft", "jane@gmail.test", "t"))).toBeInstanceOf(accounts.OAuthIdentityMismatch);
    const stillBroken = (await stored())[0]!;
    expect(stillBroken.oauth_error).toBe("invalid_grant");
    expect(decrypt(stillBroken.oauth_refresh_token)).toBe("refresh-secret");

    const notFound = await rejects(() => accounts.reconnectOAuthEmailAccount(other, id, "google", "jane@gmail.test", "t"));
    expect(notFound).toBeInstanceOf(accounts.EmailAccountError);
    expect(notFound).not.toBeInstanceOf(accounts.OAuthIdentityMismatch);

    await accounts.reconnectOAuthEmailAccount(owner, id, "google", "Jane@Gmail.test", "fresh-secret");
    const [row] = await stored();
    expect(row).toMatchObject({ oauth_error: null, oauth_error_at: null });
    expect(decrypt(row!.oauth_refresh_token)).toBe("fresh-secret");
  });
});

describe("pipeline side", () => {
  test("loadEmailAccounts hands over the decrypted refresh token with the row it is written back to", async () => {
    const { id } = await accounts.createOAuthEmailAccount(owner, oauthInput());
    await accounts.createEmailAccount(owner, passwordInput());
    const [oauth, plain] = await loadEmailAccounts(owner);
    expect(oauth).toMatchObject({
      user: "jane@gmail.test", host: "imap.gmail.com", password: "",
      oauth: { provider: "google", refreshToken: "refresh-secret", userId: owner, accountId: id, failed: false },
    });
    expect(plain).toMatchObject({ user: "plain@example.test", password: "hunter2-secret" });
    expect(plain!.oauth).toBeUndefined();
  });

  test("a rotated token is stored encrypted and a dead grant is marked, then cleared by the next working refresh", async () => {
    const { id } = await accounts.createOAuthEmailAccount(owner, oauthInput({ provider: "microsoft", host: "outlook.office365.com" }));

    await tokenState.recordGrantFailed(owner, id, "invalid_grant");
    let [row] = await stored();
    expect(row).toMatchObject({ oauth_error: "invalid_grant" });
    expect(row!.oauth_error_at).not.toBeNull();
    expect((await loadEmailAccounts(owner))[0]!.oauth!.failed).toBe(true);
    expect((await accounts.listEmailAccounts(owner))[0]).toMatchObject({ authKind: "microsoft", oauthError: "invalid_grant" });

    await tokenState.recordGrantWorking(owner, id, "rotated-secret");
    [row] = await stored();
    expect(row).toMatchObject({ oauth_error: null, oauth_error_at: null });
    expect(row!.oauth_refresh_token).not.toContain("rotated-secret");
    expect(decrypt(row!.oauth_refresh_token)).toBe("rotated-secret");

    await tokenState.recordGrantWorking(owner, id);
    expect(decrypt((await stored())[0]!.oauth_refresh_token)).toBe("rotated-secret");
  });

  test("the writer touches only OAuth rows of its own account, and only with a well-formed code", async () => {
    const oauth = await accounts.createOAuthEmailAccount(owner, oauthInput());
    const plain = await accounts.createEmailAccount(owner, passwordInput());

    await tokenState.recordGrantFailed(owner, plain.id, "invalid_grant");
    await tokenState.recordGrantFailed(other, oauth.id, "invalid_grant");
    expect((await stored()).map((r) => r.oauth_error)).toEqual([null, null]);

    expect(await rejects(() => tokenState.recordGrantFailed(owner, oauth.id, "Not A Code"))).toBeInstanceOf(Error);
    expect((await stored())[0]!.oauth_error).toBeNull();
  });
});
