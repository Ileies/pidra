// The ledger of model work outside a briefing: the real client, budget and SQL behind a fake SDK. What an entry point
// names is counted for that account and kind only, a streamed turn included, and a failed write never costs the answer.
import { afterAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { addAccount, BRIDGE_OWNER_ID, useTestDatabase } from "./fixtures/database";
import { requireTenantId } from "../src/db/tenant-id";

const database = await useTestDatabase();
const { sql } = database;
process.env.OPENAI_API_KEY = "synthetic-model-usage";
class FakeOpenAI {
  responses = { create: async () => ({ status: "completed", output_text: "ok", output: [], service_tier: "flex", usage: { input_tokens: 100, output_tokens: 7 } }) };
}
const real = await import("openai");
mock.module("openai", () => ({ ...real, default: FakeOpenAI }));
afterAll(() => { mock.restore(); });

const { synthesize } = await import("../src/ai/openai");
const { withAccountBudget, withAgentTurn } = await import("../src/usage/account-budget");
const { meterModelUsage } = await import("../src/usage/model-usage");
const OWNER = requireTenantId(BRIDGE_OWNER_ID);
const READER = requireTenantId("33333333-3333-4333-8333-333333333333");
await addAccount(database, READER, "reader@example.test");

const rows = async () => [...await sql`SELECT user_id, kind, calls, tokens_in::int AS i, tokens_out::int AS o, day = (now() AT TIME ZONE 'UTC')::date AS today FROM model_usage ORDER BY user_id, kind`];
beforeEach(async () => { await sql`DELETE FROM model_usage`; });

test("an assistant turn, a deep dive and the weekly review add up per account and kind, the uncapped owner included", async () => {
  await withAgentTurn(OWNER, async () => { await synthesize("s", "one"); await synthesize("s", "two"); });
  await withAgentTurn(READER, () => synthesize("s", "three"));
  await withAccountBudget(READER, () => meterModelUsage(READER, "deepen", () => synthesize("s", "four")));
  await meterModelUsage(OWNER, "meta_run", () => synthesize("s", "five"));
  expect(await rows()).toEqual([
    { user_id: READER, kind: "assistant", calls: 1, i: 100, o: 7, today: true },
    { user_id: READER, kind: "deepen", calls: 1, i: 100, o: 7, today: true },
    { user_id: OWNER, kind: "assistant", calls: 2, i: 200, o: 14, today: true },
    { user_id: OWNER, kind: "meta_run", calls: 1, i: 100, o: 7, today: true },
  ].sort((x, y) => x.user_id.localeCompare(y.user_id) || x.kind.localeCompare(y.kind)));
});

test("a streamed turn is counted although its calls come after the handler returned", async () => {
  const stream = await withAgentTurn(OWNER, async () => ({ done: Bun.sleep(1).then(() => synthesize("s", "late")) }));
  await stream.done;
  expect(await rows()).toMatchObject([{ user_id: OWNER, kind: "assistant", calls: 1 }]);
});

test("a call nobody named is not counted, and a ledger that fails costs only the count", async () => {
  await synthesize("s", "a briefing's own call");
  expect(await rows()).toEqual([]);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const nobody = requireTenantId("44444444-4444-4444-8444-444444444444");
  expect((await meterModelUsage(nobody, "deepen", () => synthesize("s", "x"))).text).toBe("ok");
  expect(warn.mock.calls.flat().join(" ")).toContain("could not record deepen model usage");
  warn.mockRestore();
  expect(await rows()).toEqual([]);
});
