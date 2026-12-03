// src/ai/jev-ledger.ts against real SQL: one row per decision identity, a retry replaces a failure
// but never a success, off results leave no trace, and no source text is stored. No mocks.
import { beforeEach, describe, expect, test } from "bun:test";
import { addAccount, superuserSql, useTestDatabase } from "./fixtures/database";
import { requireTenantId } from "../src/db/tenant-id";

const database = await useTestDatabase();
const { db, jevDecisions, pipelineRuns } = await import("../src/db");
const { recordJevDecision, stateHash } = await import("../src/ai/jev-ledger");
const { JEV_MODEL } = await import("../src/ai/jev");
const OWNER = (await import("../src/db/owner")).ownerUserId();

let runId = "";
beforeEach(async () => {
  await database.sql`truncate pipeline_runs cascade`;
  [{ id: runId }] = await db.insert(pipelineRuns).values({ runDate: "2026-10-05" }).returning({ id: pipelineRuns.id });
});

const base = { task: "news_impact", model: JEV_MODEL, rubricVersion: "synthetic-v1", mode: "shadow" } as const;
const ok = { ...base, status: "ok", answers: { impact: { type: "score", score: 1.2 } }, tokensIn: 100, tokensOut: 20, latencyMs: 300 } as never;
const failed = { ...base, status: "error", code: "timeout", message: "Jev request timed out", latencyMs: 8000 } as never;
const entry = (over: Record<string, unknown> = {}) => ({ runId, subjectKey: "story-1", state: "Synthetic public event", ...over });
const rows = () => db.select().from(jevDecisions);

describe("jev ledger", () => {
  test("off results record nothing", async () => {
    const off = { ...base, mode: "off", status: "off" } as never;
    expect(await recordJevDecision(OWNER, off, entry())).toBe(false);
    expect(await rows()).toHaveLength(0);
  });

  test("stores answers, usage and a hash, not the state text", async () => {
    expect(await recordJevDecision(OWNER, ok, entry())).toBe(true);
    const [row] = await rows();
    expect(row.status).toBe("ok");
    expect(row.tokensIn).toBe(100);
    expect(row.stateHash).toBe(stateHash("Synthetic public event"));
    expect(JSON.stringify(row)).not.toContain("Synthetic public event");
    expect(row.influencedReport).toBe(false);
  });

  test("a retry is idempotent and replaces a failure with the success", async () => {
    await recordJevDecision(OWNER, failed, entry());
    await recordJevDecision(OWNER, ok, entry());
    await recordJevDecision(OWNER, ok, entry());
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0].status).toBe("ok");
  });

  test("a later failure never overwrites a recorded success", async () => {
    await recordJevDecision(OWNER, ok, entry());
    await recordJevDecision(OWNER, failed, entry());
    const [row] = await rows();
    expect(row.status).toBe("ok");
    expect(row.errorCode).toBeNull();
  });

  test("a failure is recorded with its code", async () => {
    await recordJevDecision(OWNER, failed, entry());
    const [row] = await rows();
    expect(row.status).toBe("error");
    expect(row.errorCode).toBe("timeout");
    expect(row.answers).toBeNull();
  });

  test("a different subject or rubric version is its own row", async () => {
    await recordJevDecision(OWNER, ok, entry());
    await recordJevDecision(OWNER, ok, entry({ subjectKey: "story-2" }));
    await recordJevDecision(OWNER, { ...(ok as object), rubricVersion: "synthetic-v2" } as never, entry());
    expect(await rows()).toHaveLength(3);
  });

  test("a shadow decision changes nothing outside the ledger", async () => {
    const sql = database.sql;
    const [raw] = await sql`insert into raw_items (run_date, source_type, raw_content) values ('2026-10-05', 'web_news', 'x') returning id`;
    await sql`insert into extractions (raw_item_id, run_date, relevance_score, gate_passed, included_in_report) values (${raw!.id}, '2026-10-05', 4, true, false)`;
    await sql`insert into daily_reports (report_date, full_report) values ('2026-10-05', 'final report')`;
    const snapshot = async () => JSON.stringify([
      await sql`select * from raw_items order by id`,
      await sql`select * from extractions order by id`,
      await sql`select * from daily_reports order by id`,
      await sql`select * from report_actions order by id`,
      await sql`select * from skill_executions order by id`,
      await sql`select id, status, step_errors from pipeline_runs order by id`,
    ]);
    const before = await snapshot();
    await recordJevDecision(OWNER, ok, entry());
    await recordJevDecision(OWNER, failed, entry({ subjectKey: "story-2" }));
    expect(await snapshot()).toBe(before);
    expect(await rows()).toHaveLength(2);
  });

  test("another account can neither write into this account's run nor see its decisions", async () => {
    const other = requireTenantId(crypto.randomUUID());
    await addAccount(database, other, "other@example.test");
    const su = superuserSql(database);
    expect(await recordJevDecision(OWNER, ok, entry())).toBe(true);

    await recordJevDecision(other, failed, entry());
    expect(await su`select user_id, status from jev_decisions`).toEqual([{ user_id: OWNER, status: "ok" }]);

    const [{ id: otherRun }] = await su`insert into pipeline_runs (user_id, run_date) values (${other}, '2026-10-05') returning id`;
    expect(await recordJevDecision(other, ok, entry({ runId: otherRun }))).toBe(true);
    expect((await su`select user_id from jev_decisions order by user_id`).map((r: { user_id: string }) => r.user_id).sort()).toEqual([OWNER, other].sort());
    await su.close();
  });

  test("a write failure returns false instead of throwing", async () => {
    expect(await recordJevDecision(OWNER, ok, entry({ runId: "00000000-0000-0000-0000-000000000000" }))).toBe(false);
  });
});
