// Protects the Brave client's budget rule (CLAUDE.md): every actual request, a retry included, first
// reserves one of the account's daily calls and is made with the key that hands out; a failed reservation
// (spent day, no key, database down) sends nothing and is not retried. The reservation itself is a stub
// here, its SQL is tests-db/brave-quota.test.ts; fetch and Bun.sleep are spies, so nothing waits or leaves the machine.
import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { requireTenantId } from "../src/db/tenant-id";

const USER = requireTenantId("00000000-0000-4000-8000-0000000000b1");
const reserved: string[] = [];
/** Calls the stubbed reservation still grants; past them it throws like a spent day. */
let left = 30;
let reservationFailure: Error | null = null;
mock.module("../src/search/account-key", () => ({
  reserveBraveCall: async (user: string) => {
    reserved.push(user);
    if (reservationFailure) throw reservationFailure;
    if (left <= 0) throw new Error("Brave Search daily limit of 30 requests reached");
    left--;
    return `key-of-${user}`;
  },
}));
const { braveSearch, braveContext } = await import("../src/search/brave?brave-test");

type FetchCall = { url: URL; headers: Record<string, string> };
let fetched: FetchCall[] = [];
let responses: (() => Response)[] = [];
let sleeps: number[] = [];
let fetchSpy: ReturnType<typeof spyOn>;
let sleepSpy: ReturnType<typeof spyOn>;

const json = (body: unknown, init?: ResponseInit) => () => new Response(JSON.stringify(body), init);
const webHit = { web: { results: [{ title: "T", url: "https://example.com/a", description: "D", age: "2 hours ago", page_age: "2026-10-05T01:00:00" }] } };

beforeEach(() => {
  reserved.length = 0;
  left = 30;
  reservationFailure = null;
  fetched = [];
  responses = [];
  sleeps = [];
  setSystemTime(new Date("2026-10-05T12:00:00Z"));
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string | URL | Request, init?: RequestInit) => {
    fetched.push({ url: new URL(String(url)), headers: (init?.headers ?? {}) as Record<string, string> });
    return (responses.shift() ?? json(webHit))();
  }) as typeof fetch);
  sleepSpy = spyOn(Bun, "sleep").mockImplementation((async (ms: number) => {
    sleeps.push(Number(ms));
  }) as typeof Bun.sleep);
});

afterEach(() => {
  setSystemTime();
  fetchSpy.mockRestore();
  sleepSpy.mockRestore();
});

test("a search reserves one call for today, sends one request with the key, and maps the results", async () => {
  const out = await braveSearch(USER, "budget vote", 3);

  expect(reserved).toEqual([USER]);
  expect(fetched).toHaveLength(1);
  expect(fetched[0].url.pathname).toBe("/res/v1/web/search");
  expect(fetched[0].url.searchParams.get("q")).toBe("budget vote");
  expect(fetched[0].url.searchParams.get("count")).toBe("3");
  expect(fetched[0].url.searchParams.get("freshness")).toBe("pd");
  expect(fetched[0].headers["X-Subscription-Token"]).toBe(`key-of-${USER}`);
  expect(out.results).toEqual([{ title: "T", url: "https://example.com/a", description: "D", age: "2 hours ago", publishedAt: "2026-10-05T01:00:00", extraSnippets: undefined }]);
});

test("freshness 'any' drops the filter, news uses the news endpoint, and braveContext reserves a call too", async () => {
  await braveSearch(USER, "q", 5, { freshness: "any" });
  responses.push(json({ results: [{ title: "N", url: "https://example.com/n" }] }));
  const news = await braveSearch(USER, "q", 5, { kind: "news" });
  responses.push(json({ grounding: { generic: [{ title: "G", url: "https://example.com/g", snippets: ["s"] }] }, sources: {} }));
  const ctx = await braveContext(USER, "q");

  expect(fetched[0].url.searchParams.has("freshness")).toBe(false);
  expect(fetched[1].url.pathname).toBe("/res/v1/news/search");
  expect(news.results[0].title).toBe("N");
  expect(fetched[2].url.pathname).toBe("/res/v1/llm/context");
  expect(ctx.results[0]).toMatchObject({ title: "G", extraSnippets: ["s"] });
  expect(reserved).toHaveLength(3);
});

test("every retry reserves its own call, and the third failure is final", async () => {
  responses.push(json({}, { status: 500 }), json({}, { status: 503 }), json({}, { status: 500 }));

  await expect(braveSearch(USER, "q")).rejects.toThrow("Brave Search error 500");

  expect(fetched).toHaveLength(3);
  expect(reserved).toHaveLength(3);
});

test("a retry that finds the quota spent stops there instead of sending a request", async () => {
  left = 1;
  responses.push(json({}, { status: 500 }));

  await expect(braveSearch(USER, "q")).rejects.toThrow("daily limit");

  expect(fetched).toHaveLength(1);
  expect(reserved).toHaveLength(2);
});

test("a 429 waits as long as the rate-limit header asks (capped at 10 s) before retrying", async () => {
  responses.push(() => new Response("slow down", { status: 429, headers: { "x-ratelimit-reset": "3, 60" } }), json(webHit));
  await braveSearch(USER, "q");
  expect(sleeps).toContain(3000);
  expect(fetched).toHaveLength(2);

  sleeps = [];
  responses.push(() => new Response("slow down", { status: 429, headers: { "x-ratelimit-reset": "600" } }), json(webHit));
  await braveSearch(USER, "q");
  expect(sleeps).toContain(10_000);
});

test("a client error is not retried and still costs exactly the one call it used", async () => {
  responses.push(json({ error: "bad query" }, { status: 422 }));

  await expect(braveSearch(USER, "q")).rejects.toThrow("Brave Search error 422");

  expect(fetched).toHaveLength(1);
  expect(reserved).toHaveLength(1);
});

test("a failed reservation (spent day, no key, database down) is final: no request, no retry", async () => {
  reservationFailure = new Error("connection refused");

  await expect(braveSearch(USER, "q")).rejects.toThrow("connection refused");

  expect(fetched).toHaveLength(0);
  expect(reserved).toHaveLength(1);
});

test("onAttempt fires once per request actually sent, not per search", async () => {
  let attempts = 0;
  responses.push(json({}, { status: 500 }), json(webHit));
  await braveSearch(USER, "q", 5, { onAttempt: () => attempts++ });
  expect(attempts).toBe(2);
});
