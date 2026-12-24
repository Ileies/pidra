// Source selection uses the authenticated account, never the migrated owner's or another account's configuration.
import { expect, test } from "bun:test";
import { requireTenantId, type TenantId } from "../src/db/tenant-id";
import { BRIDGE_OWNER_ID, useTestDatabase } from "./fixtures/database";
import { createTenantAppRole } from "./fixtures/tenant-app-role";

const fixture = await useTestDatabase();
const { sql } = fixture;
const app = await createTenantAppRole(fixture, {
  email_accounts: ["SELECT"], newsletter_sender_rules: ["SELECT"], rss_feeds: ["SELECT"],
});
const [accountA, accountB, newAccount] = Array.from({ length: 3 }, () => requireTenantId(crypto.randomUUID()));
await sql`INSERT INTO users (id, email) VALUES
  (${accountA}, 'first@example.test'), (${accountB}, 'second@example.test'), (${newAccount}, 'new@example.test')`;
const [mailA] = await sql<{ id: string }[]>`INSERT INTO email_accounts
    (user_id, label, host, account_user, password, kind)
  VALUES (${accountA}, 'mine', 'imap.mine.example.test', 'mine@example.test', 'Synthetic A', 'news')
  RETURNING id`;
await sql`INSERT INTO email_accounts (user_id, label, host, account_user, password) VALUES
  (${accountB}, 'foreign', 'imap.other.example.test', 'other@example.test', 'Synthetic B'),
  (${BRIDGE_OWNER_ID}, 'owner-legacy', 'imap.legacy.example.test', 'legacy@example.test', 'Synthetic legacy')`;
await sql`INSERT INTO newsletter_sender_rules (user_id, match_kind, pattern, source_name) VALUES
  (${accountA}, 'domain', 'mine.example.test', 'my-domain'),
  (${accountA}, 'address', 'mine@example.test', 'my-address'),
  (${accountB}, 'domain', 'other.example.test', 'foreign'),
  (${BRIDGE_OWNER_ID}, 'address', 'legacy@example.test', 'owner-legacy')`;
await sql`INSERT INTO rss_feeds (user_id, source_name, url) VALUES
  (${accountA}, 'my-feed', 'https://mine.example.test/rss'),
  (${accountB}, 'other-feed', 'https://other.example.test/rss'),
  (${BRIDGE_OWNER_ID}, 'owner-legacy-feed', 'https://legacy.example.test/rss')`;

process.env.DATABASE_URL = app.url;
const { loadEmailAccounts } = await import("../src/config/email-accounts");
const { loadNewsletterConfig } = await import("../src/config/newsletter-sources");
const { loadRssFeeds } = await import("../src/config/rss-feeds");

test("bound tenant reads exclude other users and the migrated owner's settings", async () => {
  // The fixture grants SELECT to a non-privileged app role without enabling RLS; predicates are tested independently.
  const [ours, theirs, empty] = await Promise.all([accountA, accountB, newAccount].map(async (user) => {
    const [newsletter, feeds, mail] = await Promise.all([
      loadNewsletterConfig(user), loadRssFeeds(user), loadEmailAccounts(user, (x) => "fixture:" + x),
    ]);
    return { newsletter, feeds, mail: mail.map(({ label, password }) => ({ label, password })) };
  }));
  expect(ours).toEqual({
    newsletter: { domains: { "mine.example.test": "my-domain" }, addresses: { "mine@example.test": "my-address" } },
    feeds: [{ sourceName: "my-feed", url: "https://mine.example.test/rss" }],
    mail: [{ label: "mine", password: "fixture:Synthetic A" }],
  });
  expect(theirs).toEqual({
    newsletter: { domains: { "other.example.test": "foreign" }, addresses: {} },
    feeds: [{ sourceName: "other-feed", url: "https://other.example.test/rss" }],
    mail: [{ label: "foreign", password: "fixture:Synthetic B" }],
  });
  expect(empty).toEqual({ newsletter: { domains: {}, addresses: {} }, feeds: [], mail: [] });
});

test("injected email reader runs after commit and knows only the requested account and row", async () => {
  const accounts = await loadEmailAccounts(accountA, async (ciphertext, context) => {
    expect(ciphertext).toBe("Synthetic A");
    expect(context).toEqual({ userId: accountA, accountId: mailA.id });
    const [activity] = await sql<{ held: number }[]>`
      SELECT count(*)::int AS held FROM pg_stat_activity WHERE usename = ${app.role} AND xact_start IS NOT NULL`;
    expect(activity.held).toBe(0);
    return "synthetic callback result";
  });
  expect(accounts).toHaveLength(1);
  expect(accounts[0]).toMatchObject({
    password: "synthetic callback result", kind: "news", folder: "INBOX",
  });
});

test("no tenant cache and an invalid identity cannot fall back to the old single-owner scope", async () => {
  const first = await loadNewsletterConfig(accountA);
  first.domains["mine.example.test"] = "local change";
  expect((await loadNewsletterConfig(accountA)).domains["mine.example.test"]).toBe("my-domain");

  await sql`UPDATE rss_feeds SET url = 'https://mine.example.test/new' WHERE user_id = ${accountA}`;
  expect((await loadRssFeeds(accountA))[0]?.url).toBe("https://mine.example.test/new");
  expect((await loadRssFeeds(accountB))[0]?.url).toBe("https://other.example.test/rss");

  await sql`UPDATE email_accounts SET password = 'Synthetic updated' WHERE user_id = ${accountA}`;
  expect((await loadEmailAccounts(accountA, (value) => value))[0]?.password).toBe("Synthetic updated");

  // A mailbox that is switched off is never handed out, and its credential is not even decrypted.
  await sql`UPDATE email_accounts SET disabled_at = now() WHERE user_id = ${accountA}`;
  expect(await loadEmailAccounts(accountA, () => { throw new Error("must not decrypt"); })).toEqual([]);
  expect(await loadEmailAccounts(accountB, (value) => value)).toHaveLength(1);
  await sql`UPDATE email_accounts SET disabled_at = NULL WHERE user_id = ${accountA}`;
  expect(await loadEmailAccounts(accountA, (value) => value)).toHaveLength(1);

  const invalid = "legacy" as TenantId;
  await expect(loadNewsletterConfig(invalid)).rejects.toThrow("A valid account identity is required");
  await expect(loadRssFeeds(invalid)).rejects.toThrow("A valid account identity is required");
  await expect(loadEmailAccounts(invalid, () => { throw new Error("must not call"); }))
    .rejects.toThrow("A valid account identity is required");
});
