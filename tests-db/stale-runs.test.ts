// The stale-run sweep and the one-running-per-day rule of src/pipeline/run.ts against real SQL: a run left
// `running` long ago is closed as failed, a recent one, a finished one and another account's are left alone.
import { beforeEach, describe, expect, test } from "bun:test";
import { BRIDGE_OWNER_ID, useTestDatabase } from "./fixtures/database";
import { superuserSql, useAppConnection } from "./fixtures/app-connection";
import { requireTenantId } from "../src/db/tenant-id";

process.env.OPENAI_API_KEY ??= "synthetic-key-for-import";
const database = await useTestDatabase();
await useAppConnection(database, { pipeline_runs: ["SELECT", "INSERT", "UPDATE"] });
const { BLOCKING_RUN_HOURS } = await import("../src/pipeline/stale-runs");
const { sweepTenantStaleRuns } = await import("../src/pipeline/tenant-run-store");
const { runPipeline } = await import("../src/pipeline/run");

const NOW = new Date("2026-10-08T12:00:00Z");
const su = superuserSql(database);
const owner = requireTenantId(BRIDGE_OWNER_ID);
const other = requireTenantId(crypto.randomUUID());
await su`insert into users (id, email) values (${other}, 'other@example.test')`;

beforeEach(async () => {
  await su`truncate pipeline_runs cascade`;
});

const insert = (status: string, startedAt: string, user: string = owner) =>
  su`insert into pipeline_runs (user_id, run_date, status, started_at) values (${user}, '2026-10-07', ${status}, ${startedAt}) returning id`
    .then((rows: { id: string }[]) => rows[0].id);

const rowOf = async (id: string) => (await su`select status, failed_step, completed_at, duration_ms, step_errors from pipeline_runs where id = ${id}`)[0];

describe("sweepTenantStaleRuns", () => {
  test("closes a run left running for more than six hours as abandoned", async () => {
    const id = await insert("running", "2026-10-07T05:00:00Z");
    expect(await sweepTenantStaleRuns(owner, NOW)).toBe(1);

    const row = await rowOf(id);
    expect(row.status).toBe("failed");
    expect(row.failed_step).toBe("abandoned");
    expect(row.completed_at).not.toBeNull();
    expect(Number(row.duration_ms)).toBe(31 * 3_600_000);
    expect(row.step_errors[0].step).toBe("abandoned");
  });

  test("leaves a recent running run, and finished runs, alone", async () => {
    const recent = await insert("running", "2026-10-08T09:00:00Z");
    const done = await insert("completed", "2026-10-06T05:00:00Z");
    const failed = await insert("failed", "2026-10-06T05:00:00Z");
    expect(await sweepTenantStaleRuns(owner, NOW)).toBe(0);

    expect((await rowOf(recent)).status).toBe("running");
    expect((await rowOf(done)).status).toBe("completed");
    expect((await rowOf(failed)).failed_step).toBeNull();
  });

  test("a run past the blocking age is closed so the day's next run can start under pipeline_runs_one_running", async () => {
    const dead = await insert("running", "2026-10-07T07:00:00Z");
    expect(await sweepTenantStaleRuns(owner, NOW, BLOCKING_RUN_HOURS)).toBe(1);
    expect((await rowOf(dead)).failed_step).toBe("abandoned");
    await insert("running", "2026-10-07T12:00:00Z");
  });

  test("never closes another account's run", async () => {
    const theirs = await insert("running", "2026-10-07T05:00:00Z", other);
    expect(await sweepTenantStaleRuns(owner, NOW)).toBe(0);
    expect((await rowOf(theirs)).status).toBe("running");
    expect(await sweepTenantStaleRuns(other, NOW)).toBe(1);
  });
});

describe("one running run per day", () => {
  test("runPipeline refuses to start beside a live run of the same day instead of running twice", async () => {
    const day = new Date().toISOString().slice(0, 10);
    await su`insert into pipeline_runs (user_id, run_date, status, started_at) values (${owner}, ${day}, 'running', now())`;
    await expect(runPipeline(owner, day)).rejects.toThrow(/already in progress/);
    expect(await su`select count(*)::int as n from pipeline_runs`).toEqual([{ n: 1 }]);
  });
});
