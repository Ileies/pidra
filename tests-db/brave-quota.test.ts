// The account's Brave key and daily count (src/search/account-key.ts) against real SQL: each account
// searches with its own key, the count is per account and UTC day, stops at 30, and holds when two
// processes race (a second copy of the client has its own request queue, so only the database is shared,
// as with two real processes). A search outside a run leaves the day's briefing its calls until that is written. fetch and Bun.sleep are spies, so nothing waits and nothing leaves the machine.
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { encryptSecret } from "../src/config/crypto";
import { requireTenantId } from "../src/db/tenant-id";
import { addAccount, BRIDGE_OWNER_ID, superuserSql, useTestDatabase } from "./fixtures/database";

process.env.CONFIG_ENCRYPTION_KEY ??= "0".repeat(64);
const database = await useTestDatabase();
const su = superuserSql(database);
const first = await import("../src/search/brave");
const second = await import("../src/search/brave?second-process");
const { BraveKeyMissing, hasBraveKey } = await import("../src/search/account-key");
const { traceRun } = await import("../src/util/trace");

const A = requireTenantId(BRIDGE_OWNER_ID);
const B = requireTenantId(crypto.randomUUID());
const NO_KEY = requireTenantId(crypto.randomUUID());
await addAccount(database, B, "b@example.test");
await addAccount(database, NO_KEY, "no-key@example.test");

let keysSent: string[] = [];
let status = 200;
let fetchSpy: ReturnType<typeof spyOn>;
let sleepSpy: ReturnType<typeof spyOn>;

const TODAY = "2026-10-05";
const count = async (user: string) => (await su`select brave_calls_day::text as day, brave_calls as calls from user_settings where user_id = ${user}`)[0] as { day: string | null; calls: number };
const finishRun = (user: string, status: string, day = TODAY) => su`insert into pipeline_runs (user_id, run_date, status) values (${user}, ${day}, ${status}) returning id`
  .then((rows: { id: string }[]) => rows[0]!.id);
const setCalls = (user: string, day: string, calls: number) => su`update user_settings set brave_calls_day = ${day}, brave_calls = ${calls} where user_id = ${user}`;

beforeEach(async () => {
  await su`truncate user_settings`;
  await su`truncate pipeline_runs cascade`;
  // Today's and tomorrow's briefings are written, so nothing is held back (the last describe is about when it is).
  for (const user of [A, B]) for (const day of [TODAY, "2026-10-06"]) await finishRun(user, "completed", day);
  await su`insert into user_settings (user_id, brave_api_key) values (${A}, ${encryptSecret("key-of-account-a")}), (${B}, ${encryptSecret("key-of-account-b")}), (${NO_KEY}, null)`;
  keysSent = [];
  status = 200;
  setSystemTime(new Date("2026-10-05T12:00:00Z"));
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (_url: unknown, init?: RequestInit) => {
    keysSent.push((init?.headers as Record<string, string>)["X-Subscription-Token"]!);
    return new Response(JSON.stringify({ web: { results: [] } }), { status });
  }) as unknown as typeof fetch);
  sleepSpy = spyOn(Bun, "sleep").mockImplementation((async () => {}) as typeof Bun.sleep);
});

afterEach(() => {
  setSystemTime();
  fetchSpy.mockRestore();
  sleepSpy.mockRestore();
});

describe("whose key", () => {
  test("each account searches with its own key and counts its own calls", async () => {
    await first.braveSearch(A, "a");
    await first.braveContext(B, "b");
    await first.braveSearch(A, "c");
    expect(keysSent).toEqual(["key-of-account-a", "key-of-account-b", "key-of-account-a"]);
    expect(await count(A)).toEqual({ day: TODAY, calls: 2 });
    expect(await count(B)).toEqual({ day: TODAY, calls: 1 });
  });

  test("one account's spent day does not stop another", async () => {
    await setCalls(A, TODAY, 30);
    await expect(first.braveSearch(A, "q")).rejects.toThrow(/daily limit/);
    await first.braveSearch(B, "q");
    expect(keysSent).toEqual(["key-of-account-b"]);
  });

  test("without a key nothing is sent, not even with one in the environment", async () => {
    process.env.BRAVE_SEARCH_API_KEY = "installation-wide-key";
    try {
      await expect(first.braveSearch(NO_KEY, "q")).rejects.toThrow(BraveKeyMissing);
      // No settings row at all is the same as a row without a key.
      await su`delete from user_settings where user_id = ${NO_KEY}`;
      await expect(first.braveSearch(NO_KEY, "q")).rejects.toThrow(BraveKeyMissing);
    } finally {
      delete process.env.BRAVE_SEARCH_API_KEY;
    }
    expect(keysSent).toEqual([]);
    expect([await hasBraveKey(NO_KEY), await hasBraveKey(A)]).toEqual([false, true]);
  });
});

describe("the daily count", () => {
  test("a new UTC day starts again, and the day is the UTC one, not the local one", async () => {
    await setCalls(A, TODAY, 30);
    setSystemTime(new Date("2026-10-05T23:59:00Z"));
    await expect(first.braveSearch(A, "late")).rejects.toThrow(/daily limit/);
    setSystemTime(new Date("2026-10-06T00:00:30Z"));
    await first.braveSearch(A, "early");
    expect(await count(A)).toEqual({ day: "2026-10-06", calls: 1 });
  });

  test("the 30th call is allowed, the 31st is refused with no request sent", async () => {
    await setCalls(A, TODAY, 29);
    await first.braveSearch(A, "thirtieth");
    await expect(first.braveSearch(A, "thirty-first")).rejects.toThrow("Brave Search daily limit of 30 requests reached");
    await expect(first.braveContext(A, "again")).rejects.toThrow(/daily limit/);
    expect(await count(A)).toEqual({ day: TODAY, calls: 30 });
    expect(keysSent).toHaveLength(1);
  });

  test("a refused reservation is final: no retry, so at most the one pacing wait", async () => {
    await setCalls(A, TODAY, 30);
    await expect(first.braveSearch(A, "q")).rejects.toThrow(/daily limit/);
    // The clock is frozen, so the 1.1 s pacing wait fires on every request; a retry would add a second sleep.
    expect(sleepSpy.mock.calls.length).toBeLessThanOrEqual(1);
    expect(keysSent).toEqual([]);
  });

  test("every retry of a failing request takes its own call, and the retries stop when the day is spent", async () => {
    status = 500;
    await setCalls(A, TODAY, 28);
    await expect(first.braveSearch(A, "q")).rejects.toThrow(/daily limit/);
    expect(keysSent).toHaveLength(2);
    expect((await count(A)).calls).toBe(30);
  });

  test("a rejected key is not retried and costs the one call", async () => {
    status = 401;
    await expect(first.braveSearch(A, "q")).rejects.toThrow(/Brave Search error 401/);
    expect(keysSent).toHaveLength(1);
    expect((await count(A)).calls).toBe(1);
  });

  test("two processes racing for the last calls get exactly the remaining number through", async () => {
    await setCalls(A, TODAY, 20);
    const outcomes = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? first : second).braveSearch(A, `q${i}`).then(() => "ok", () => "refused")));
    expect(outcomes.filter((o) => o === "ok")).toHaveLength(10);
    expect(keysSent).toHaveLength(10);
    expect((await count(A)).calls).toBe(30);
  });
});

describe("the day's briefing comes first", () => {
  const outcome = () => first.braveSearch(A, "q").then(() => "ok", (err: Error) => err.message);
  beforeEach(async () => { await su`truncate pipeline_runs cascade`; });

  test("until it is written, a search outside it gets the one call it can spare; the briefing gets the rest", async () => {
    expect(await outcome()).toBe("ok");
    expect(await outcome()).toMatch(/kept for today's briefing/);
    const run = await finishRun(A, "running");
    expect(await outcome()).toMatch(/kept for today's briefing/);
    await traceRun(A, run, async () => { for (let i = 0; i < 29; i++) await first.braveSearch(A, `desk ${i}`); });
    expect(await count(A)).toEqual({ day: TODAY, calls: 30 });
  });

  test("a written briefing frees what is left, and so do two failed runs but not one, which is tried again", async () => {
    await setCalls(A, TODAY, 20);
    await finishRun(A, "completed", "2026-10-04");
    await finishRun(B, "completed");
    await finishRun(A, "failed");
    expect(await outcome()).toMatch(/kept for today's briefing/);
    await finishRun(A, "failed");
    expect(await outcome()).toBe("ok");
    await su`truncate pipeline_runs cascade`;
    await finishRun(A, "completed");
    expect(await outcome()).toBe("ok");
  });
});
