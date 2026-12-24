// The welcome checklist's three writers: the content language, the one-tap starter feeds (only keys
// on the list, never a URL from the form) and the starter questions, which go to the bridge as the
// signed-in account. Real SQL; the bridge is a stubbed `fetch`.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { makeEvent, setPrivateEnv } from "./fixtures/dashboard";
import { addAccount, useTestDatabase } from "./fixtures/database";
import { verifyBridgeToken } from "../src/server/bridge-token";

const database = await useTestDatabase();
setPrivateEnv();
const ME = "77777777-7777-4777-8777-777777777777";
await addAccount(database, ME, "me@example.test");
const { actions, load } = await import("../dashboard/src/routes/welcome/+page.server");
const { STARTER_FEEDS } = await import("../dashboard/src/lib/onboarding");

const sent: { url: string; init: RequestInit }[] = [];
let upstream: () => Response = () => Response.json({ added: 4, total: 4 });
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: RequestInit = {}) => { sent.push({ url: String(input), init }); return upstream(); }) as typeof fetch;
afterAll(() => { globalThis.fetch = realFetch; });

beforeEach(async () => {
  sent.length = 0;
  upstream = () => Response.json({ added: 4, total: 4 });
  await database.sql`truncate rss_feeds, user_settings cascade`;
});

const ask = (fields: Record<string, string> = {}) => makeEvent({ body: new URLSearchParams(fields), session: { id: "s", user: ME } }) as any;
const state = async () => ((await load(makeEvent({ method: "GET", session: { id: "s", user: ME } }) as any)) as any);

describe("language", () => {
  test("saves a listed language and marks the step done; an unlisted code is a 400 and saves nothing", async () => {
    expect(await actions.language(ask({ contentLanguage: "de" }))).toMatchObject({ message: expect.stringContaining("Language saved") });
    const after = await state();
    expect([after.contentLanguage, after.state.languageChosen]).toEqual(["de", true]);

    expect(await actions.language(ask({ contentLanguage: "xx" }))).toMatchObject({ status: 400 });
    expect(await actions.language(ask({}))).toMatchObject({ status: 400 });
    expect((await state()).contentLanguage).toBe("de");
  });
});

describe("starter feeds", () => {
  test("a listed feed is added under its own name and URL, shows as added, and a second add is a 400", async () => {
    const feed = STARTER_FEEDS[0]!;
    expect(await actions.addFeed(ask({ key: feed.key }))).toMatchObject({ message: expect.stringContaining(feed.name) });
    expect([...(await database.sql`select source_name, url from rss_feeds`)]).toEqual([{ source_name: feed.name, url: feed.url }]);
    const after = await state();
    expect([after.state.feeds, after.addedFeeds]).toEqual([1, [feed.url]]);
    expect(await actions.addFeed(ask({ key: feed.key }))).toMatchObject({ status: 400, data: { error: "That source already has an RSS feed." } });
  });

  test("only a key on the list is accepted: a URL in the form changes nothing", async () => {
    for (const fields of [{}, { key: "nope" }, { key: "https://evil.example/feed.xml" }, { url: "https://evil.example/feed.xml", key: "" }]) {
      expect(await actions.addFeed(ask(fields))).toMatchObject({ status: 400, data: { error: "That feed is not on the list." } });
    }
    expect(await database.sql`select 1 from rss_feeds`).toHaveLength(0);
  });

  test("every starter feed passes the feed store's own URL rules", async () => {
    for (const feed of STARTER_FEEDS) expect(await actions.addFeed(ask({ key: feed.key })), feed.key).toMatchObject({ message: expect.any(String) });
    expect(await database.sql`select 1 from rss_feeds`).toHaveLength(STARTER_FEEDS.length);
  });
});

describe("starter questions", () => {
  test("asks the bridge as the signed-in account and says whether anything was added", async () => {
    expect(await actions.starterQuestions(ask())).toEqual({ message: "Questions added. Answer them whenever you like." });
    expect([sent[0]!.url, sent[0]!.init.method, verifyBridgeToken("dashboard-test-bridge-secret-0123456789abcdef0123", new Headers(sent[0]!.init.headers).get("X-Pidra-Bridge-Token") ?? undefined, "POST", sent[0]!.url)]).toEqual(["http://bridge.test/api/onboarding/starter-questions", "POST", ME]);
    upstream = () => Response.json({ added: 0, total: 4 });
    expect(await actions.starterQuestions(ask())).toEqual({ message: "Those questions are already in your queue." });
  });

  test("a dead bridge is a failure with a message, not a crash", async () => {
    upstream = () => { throw new Error("connect ECONNREFUSED"); };
    expect(await actions.starterQuestions(ask())).toMatchObject({ status: 503, data: { error: expect.stringContaining("not reachable") } });
  });
});

describe("GET /api/onboarding", () => {
  test("counts the signed-in account's own setup and says when it joined", async () => {
    const { GET } = await import("../dashboard/src/routes/api/onboarding/+server");
    const get = async () => (await GET(makeEvent({ method: "GET", session: { id: "s", user: ME } }) as any)).json();
    expect(await get()).toEqual({ languageChosen: false, emailAccounts: 0, feeds: 0, questions: 0, openQuestions: 0, reports: 0, joinedAt: null });

    const joined = "2026-12-24T05:35:00.000Z";
    await database.sql`insert into auth_credentials (user_id, credential_id, rp_id, public_key, created_at) values (${ME}, 'cred-1', 'localhost', 'pk', ${joined})`;
    // Another account's feed does not count.
    await database.sql`insert into rss_feeds (source_name, url) values ('Someone else', 'https://feeds.example.test/a.xml')`;
    await actions.addFeed(ask({ key: STARTER_FEEDS[0]!.key }));
    expect(await get()).toMatchObject({ feeds: 1, joinedAt: joined });
  });
});
