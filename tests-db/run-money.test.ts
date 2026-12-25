// A briefing and its bill (src/pipeline/run.ts, src/usage/report-cost.ts) against real SQL: no spent allowance stops a run,
// a dear run tells the owner and nobody else, and a run that gets a second try does not announce its failure. Phase 1 is a
// stub that ends the run, web push is captured and nothing leaves the machine.
import { beforeEach, expect, mock, spyOn, test } from "bun:test";
import { requireTenantId } from "../src/db/tenant-id";
import { addAccount, BRIDGE_OWNER_ID, superuserSql, useTestDatabase } from "./fixtures/database";

process.env.OPENAI_API_KEY ??= "synthetic-key-for-import";
process.env.PUBLIC_VAPID_KEY = "synthetic";
process.env.VAPID_PRIVATE_KEY = "synthetic";
const pushes: { to: string; title: string; body: string }[] = [];
mock.module("web-push", () => ({ default: {
  setVapidDetails: () => {},
  sendNotification: async ({ endpoint }: { endpoint: string }, payload: string) => {
    const { title, body } = JSON.parse(payload);
    pushes.push({ to: endpoint, title, body });
  },
} }));

const database = await useTestDatabase();
const su = superuserSql(database);
const budget = await import("../src/usage/account-budget");
let phase1: () => Promise<never> = async () => { throw new Error("stop here"); };
mock.module("../src/pipeline/phase1-ingest", () => ({ runPhase1: () => phase1() }));
const { runPipeline } = await import("../src/pipeline/run");
const { COST_ALARM_USD, runCostUsd, watchRunCost } = await import("../src/usage/report-cost");

const owner = requireTenantId(BRIDGE_OWNER_ID);
const reader = requireTenantId(crypto.randomUUID());
await addAccount(database, reader, "reader@example.test");
for (const user of [owner, reader]) {
  await su`insert into push_subscriptions (user_id, endpoint, p256dh, auth) values (${user}, ${user === owner ? "owner-phone" : "reader-phone"}, 'k', 'a')`;
}
const DAY = "2026-10-05";

beforeEach(async () => {
  pushes.length = 0;
  budget.resetRequestSpend();
  await su`truncate pipeline_runs cascade`;
  for (const method of ["log", "warn", "error"] as const) spyOn(console, method).mockImplementation(() => {});
  spyOn(Bun, "sleep").mockImplementation((async () => {}) as typeof Bun.sleep);
});

const costingRun = async (tokensIn: number, tokensOut: number) => {
  const [{ id }] = await su`insert into pipeline_runs (user_id, run_date, status) values (${reader}, ${DAY}, 'completed') returning id` as unknown as [{ id: string }];
  for (const step of ["phase2", "phase5"]) {
    await su`insert into pipeline_run_steps (user_id, id, run_id, step, started_at, tokens_in, tokens_out)
      values (${reader}, gen_random_uuid(), ${id}, ${step}, now(), ${tokensIn / 2}, ${tokensOut / 2})`;
  }
  return id;
};

test("an account whose allowance is spent still gets its briefing started, and every model call in it is allowed", async () => {
  await budget.withAccountBudget(reader, async () => budget.chargeModelUsage(1e9, 1e9), {});
  await expect(budget.assertAccountBudget(reader, {})).rejects.toThrow(budget.BudgetExceeded);
  let reached = 0;
  phase1 = async () => {
    budget.assertModelBudget();
    budget.chargeModelUsage(1e9, 1e9);
    budget.assertModelBudget();
    reached++;
    throw new Error("stop here");
  };
  await expect(runPipeline(reader, DAY)).rejects.toThrow("stop here");
  expect(reached).toBe(3);
});

test("only the last try announces a failure", async () => {
  await expect(runPipeline(reader, DAY, { willRetry: true })).rejects.toThrow();
  expect(pushes).toEqual([]);
  await expect(runPipeline(reader, DAY)).rejects.toThrow();
  expect(pushes).toEqual([{ to: "reader-phone", title: `PIDRA - ${DAY} failed`, body: expect.stringContaining("phase1") }]);
  expect(await su`select status, count(*)::int as n from pipeline_runs group by 1`).toEqual([{ status: "failed", n: 2 }] as never);
});

test("a run over the alarm tells the owner which account it was; one at or under it tells nobody", async () => {
  const cheap = await costingRun(2_000_000, 400_000);
  expect(await runCostUsd(reader, cheap, {})).toBeCloseTo(COST_ALARM_USD);
  await watchRunCost(reader, await costingRun(1_900_000, 400_000), DAY, {});
  expect(pushes).toEqual([]);
  await watchRunCost(reader, await costingRun(3_000_000, 400_000), DAY, {});
  expect(pushes).toEqual([{ to: "owner-phone", title: "PIDRA - a briefing cost $0.25", body: `The run of ${DAY} for reader@example.test. It was finished and delivered as usual.` }]);
});

test("a cost that cannot be worked out never reaches the briefing", async () => {
  await watchRunCost(reader, await costingRun(9_000_000, 0), DAY, { OPENAI_MODEL_SYNTHESIS: "some-other-model" });
  expect(pushes).toEqual([]);
});
