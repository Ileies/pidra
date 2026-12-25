// The daily allowance on the bridge's interactive routes: a non-owner account that has spent its model
// budget gets a 429 before anything runs, the owner never does, and a streamed turn is charged like any
// other. The model turn is stubbed (fixtures/bridge.ts); the ledger and SQL are real.
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { addAccount, useTestDatabase } from "./fixtures/database";
import { calls, loadBridge, resetStubs, stub } from "./fixtures/bridge";

const database = await useTestDatabase();
const { call } = await loadBridge();
const budget = await import("../src/usage/account-budget");
const { setPackage } = await import("../src/usage/entitlements");
const { withPipelineUser } = await import("../src/db/tenant");
const { questions } = await import("../src/db/schema");
const { requireTenantId } = await import("../src/db/tenant-id");

const READER = requireTenantId("33333333-3333-4333-8333-333333333333");
const ID = "00000000-0000-4000-8000-000000000001";
await addAccount(database, READER, "reader@example.com");
// Pro: a cap of $1 and no message limit, so only the money refuses here (messages: packages.test.ts).
await setPackage(READER, "pro");

const LIMITS = { AI_COST_PER_MTOK_IN: "1", AI_COST_PER_MTOK_OUT: "2" };
const before = Object.fromEntries(Object.keys(LIMITS).map((key) => [key, process.env[key]]));
Object.assign(process.env, LIMITS);
afterAll(() => {
  for (const [key, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => { resetStubs(); budget.resetRequestSpend(); });

/** Spends USD of the reader's day the way a request does: in the process's own tally. */
const spend = (usd: number) => budget.withAccountBudget(READER, "request", async () => budget.chargeModelUsage(usd * 1_000_000, 0));
const post = (path: string, json: unknown, as?: string) => call(path, { method: "POST", json, ...(as ? { as } : {}) });
const SPENT = { error: "Not run: the daily model budget is used up. It resets at midnight UTC." };

describe("a spent model budget", () => {
  test("chat, the streamed turn and deepen are a JSON 429 and nothing runs", async () => {
    await spend(1);
    for (const [path, body] of [["/api/chat", { message: "hi" }], ["/api/assistant/chat", { message: "hi" }], ["/api/deepen", { ids: [ID] }]] as const) {
      const res = await post(path, body, READER);
      expect([path, res.status, res.headers.get("content-type")]).toEqual([path, 429, expect.stringContaining("application/json")]);
      expect(await res.json()).toEqual(SPENT);
    }
    expect(calls).toEqual([]);
  });

  test("the owner is not capped", async () => {
    await spend(1);
    expect((await post("/api/chat", { message: "hi" })).status).toBe(200);
    expect((await post("/api/assistant/chat", { message: "hi" })).status).toBe(200);
  });

  test("a refused chapter keeps its 429 instead of the generic voice error", async () => {
    stub.chapterAudio = async () => { throw new budget.BudgetExceeded("the daily model budget is used up"); };
    const res = await call("/api/report-audio/2026-10-05/0123456789abcdef", { method: "POST", as: READER });
    expect([res.status, await res.json()]).toEqual([429, SPENT]);
  });

  test("an answer is kept and marked for a rerun, and the rerun is refused while nothing is left", async () => {
    const [q] = await withPipelineUser(READER, (tx) => tx.insert(questions)
      .values({ userId: READER, kind: "chat", question: "Is the office open?", firstAsked: "2026-10-01", lastAsked: "2026-10-01" }).returning());
    await spend(1);
    const log = spyOn(console, "error").mockImplementation(() => {});
    expect((await post(`/api/questions/${q!.id}/answer`, { answer: "Yes" }, READER)).status).toBe(200);
    const row = async () => (await withPipelineUser(READER, (tx) => tx.select().from(questions)))[0]!;
    for (let i = 0; i < 100 && (await row()).answerStatus === null; i++) await Bun.sleep(10);
    log.mockRestore();
    expect(await row()).toMatchObject({ status: "answered", answer: "Yes", answerStatus: "failed", answerOutcome: "Not run: the daily model budget is used up" });
    expect((await post(`/api/questions/${q!.id}/reprocess`, {}, READER)).status).toBe(429);
    expect(calls).toEqual([]);
  });
});

describe("what counts", () => {
  test("a streamed turn runs under the allowance: what it spends refuses the next one", async () => {
    stub.streamMessage = async function* () {
      yield { type: "conversation", id: ID };
      await Bun.sleep(1);
      budget.chargeModelUsage(1_000_000, 0);
      yield { type: "done", reply: "hello", toolCalls: [], touched: [] };
    };
    const res = await post("/api/assistant/chat", { message: "hi" }, READER);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("event: done");
    expect((await post("/api/assistant/chat", { message: "again" }, READER)).status).toBe(429);
  });
});
