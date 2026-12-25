// What each package allows on the bridge's routes: the assistant and its daily messages, listening, and
// acting on an answered question. The model turn and speech are stubbed (fixtures/bridge.ts); SQL is real.
import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { addAccount, superuserSql, useTestDatabase } from "./fixtures/database";
import { calls, loadBridge, resetStubs } from "./fixtures/bridge";
import { requireTenantId } from "../src/db/tenant-id";

const database = await useTestDatabase();
const { call } = await loadBridge();
const su = superuserSql(database);
const budget = await import("../src/usage/account-budget");
const { setPackage } = await import("../src/usage/entitlements");
const { withPipelineUser } = await import("../src/db/tenant");
const { questions } = await import("../src/db/schema");

const READER = requireTenantId("33333333-3333-4333-8333-333333333333");
const ID = "00000000-0000-4000-8000-000000000001";
const CHAPTER = "/api/report-audio/2026-10-05/0123456789abcdef";
await addAccount(database, READER, "reader@example.com");

beforeEach(async () => { resetStubs(); budget.resetRequestSpend(); await su`truncate user_settings`; });

const post = (path: string, json: unknown, as?: string) => call(path, { method: "POST", json, ...(as ? { as } : {}) });
const say = async (as?: string) => (await post("/api/chat", { message: "hi" }, as)).status;
const answered = async (id: string) => {
  const row = async () => (await su`select answer_status, answer_outcome from questions where id = ${id}`)[0]!;
  for (let i = 0; i < 100 && (await row()).answer_status === null; i++) await Bun.sleep(10);
  return row();
};
const ask = async (kind = "chat") => (await withPipelineUser(READER, (tx) => tx.insert(questions)
  .values({ userId: READER, kind: kind as "chat", question: "Is the office open?", firstAsked: "2026-10-01", lastAsked: "2026-10-01" }).returning()))[0]!.id;

describe("Mail", () => {
  beforeEach(() => setPackage(READER, "mail"));

  test("has no assistant and no audio: a 403 that says so, and nothing runs", async () => {
    for (const path of ["/api/chat", "/api/assistant/chat"]) {
      const res = await post(path, { message: "hi" }, READER);
      expect([path, res.status, await res.json()]).toEqual([path, 403, { error: "The assistant is not part of your package." }]);
    }
    for (const init of [{ path: "/api/report-audio/2026-10-05", method: "GET" }, { path: CHAPTER, method: "POST" }]) {
      const res = await call(init.path, { method: init.method, as: READER });
      expect([init.path, res.status, await res.json()]).toEqual([init.path, 403, { error: "Listening to a briefing is not part of your package." }]);
    }
    expect(calls).toEqual([]);
  });

  test("a longer read of a summarised item still works", async () => {
    expect((await post("/api/deepen", { ids: [ID] }, READER)).status).toBe(200);
  });

  test("an answer is kept and says why nothing acted on it", async () => {
    const id = await ask();
    const log = spyOn(console, "error").mockImplementation(() => {});
    expect((await post(`/api/questions/${id}/answer`, { answer: "Yes" }, READER)).status).toBe(200);
    expect(await answered(id)).toEqual({ answer_status: "failed", answer_outcome: "Not run: The assistant is not part of your package." });
    log.mockRestore();
    expect((await post(`/api/questions/${id}/reprocess`, {}, READER)).status).toBe(403);
    expect(calls).toEqual([]);
  });
});

describe("News", () => {
  test("is what an account without a stored package is on: ten assistant messages a day, no audio", async () => {
    for (let i = 0; i < 10; i++) expect(await say(READER)).toBe(200);
    const refused = await post("/api/assistant/chat", { message: "hi" }, READER);
    expect([refused.status, await refused.json()]).toEqual([429, { error: "Not run: the daily limit of 10 assistant messages is reached. It resets at midnight UTC." }]);
    expect((await call(CHAPTER, { method: "POST", as: READER })).status).toBe(403);
  });

  test("fifteen messages at once still are ten", async () => {
    const statuses = await Promise.all(Array.from({ length: 15 }, () => say(READER)));
    expect(statuses.filter((s) => s === 200).length).toBe(10);
    expect(statuses.filter((s) => s === 429).length).toBe(5);
  });

  test("the count is the day's own, and changing the package does not reset it", async () => {
    await su`insert into user_settings (user_id, agent_messages_day, agent_messages) values (${READER}, ((now() at time zone 'utc')::date - 1), 10)`;
    expect(await say(READER)).toBe(200);
    await su`update user_settings set agent_messages = 10`;
    expect(await say(READER)).toBe(429);
    await setPackage(READER, "pro");
    expect(await say(READER)).toBe(200);
    await setPackage(READER, "news");
    expect(await say(READER)).toBe(429);
  });

  test("acting on an answer is one of the ten; a review answer starts no turn and takes none", async () => {
    await su`insert into user_settings (user_id, agent_messages_day, agent_messages) values (${READER}, (now() at time zone 'utc')::date, 9)`;
    expect((await post(`/api/questions/${await ask("review")}/answer`, { answer: "Fine" }, READER)).status).toBe(200);
    expect((await post(`/api/questions/${await ask()}/answer`, { answer: "Yes" }, READER)).status).toBe(200);
    for (let i = 0; i < 100 && !calls.some(([name]) => name === "processAnswer"); i++) await Bun.sleep(10);
    expect(calls.map(([name]) => name)).toEqual(["processAnswer"]);
    expect(await say(READER)).toBe(429);
  });

  test("a message refused for money does not use up a message", async () => {
    await budget.withAccountBudget(READER, "request", async () => budget.chargeModelUsage(3_000_000, 0), {});
    expect(await say(READER)).toBe(429);
    expect((await su`select coalesce(max(agent_messages), 0)::int as n from user_settings`)[0]!.n).toBe(0);
  });
});

test("Pro and the owner have no message limit and can listen", async () => {
  await setPackage(READER, "pro");
  for (const as of [READER, undefined]) {
    for (let i = 0; i < 12; i++) expect(await say(as)).toBe(200);
    expect((await call(CHAPTER, { method: "POST", ...(as ? { as } : {}) })).status).toBe(200);
  }
});
