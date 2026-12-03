// A typed pipeline store uses explicit identity and bounded transactions, even before RLS cutover.
import { expect, test } from "bun:test";
import { createTenantAppRole } from "./fixtures/tenant-app-role";
import { useTestDatabase } from "./fixtures/database";
import { requireTenantId } from "../src/db/tenant-id";

const fixture = await useTestDatabase();
const { sql } = fixture;
const app = await createTenantAppRole(fixture, { pipeline_runs: ["SELECT", "INSERT", "UPDATE"] });
process.env.DATABASE_URL = app.url;
const { beginTenantRun, finishTenantRun, listRecentTenantRuns, sweepTenantStaleRuns } = await import("../src/pipeline/tenant-run-store");
const userA = requireTenantId(crypto.randomUUID());
const userB = requireTenantId(crypto.randomUUID());
const date = "2030-01-02";
await sql`INSERT INTO users (id,email) VALUES (${userA}, 'first@example.test'), (${userB}, 'second@example.test')`;
await sql`INSERT INTO pipeline_runs (run_date, status) VALUES (${date}, 'running')`;

test("run metadata is scoped to the explicit tenant, including same-day and legacy rows", async () => {
  const [a, b] = await Promise.all([beginTenantRun(userA, date), beginTenantRun(userB, date)]);
  if (!a || !b) throw new Error("could not start both synthetic runs");
  expect(a).not.toBe(b);
  expect(await finishTenantRun(userB, a, "completed")).toBe(false);
  expect(await finishTenantRun(userA, a, "completed")).toBe(true);
  expect(await finishTenantRun(userA, a, "failed")).toBe(false);
  const recentA = await listRecentTenantRuns(userA, "2030-01-01");
  const recentB = await listRecentTenantRuns(userB, "2030-01-01");
  expect(recentA.map(({ id, status }) => ({ id, status }))).toEqual([{ id: a, status: "completed" }]);
  expect(recentB.map(({ id, status }) => ({ id, status }))).toEqual([{ id: b, status: "running" }]);
});

test("abandoned claims can only be cleared for the current account", async () => {
  await sql.unsafe("INSERT INTO pipeline_runs (user_id, run_date, started_at) VALUES "
    + "($1, '2030-01-03', '2030-01-03 01:00Z'), ($2, '2030-01-03', '2030-01-03 01:00Z')", [userA, userB]);
  expect(await sweepTenantStaleRuns(userA, new Date("2030-01-03T08:00:00Z"))).toBe(1);
  const [ours] = await listRecentTenantRuns(userA, "2030-01-02");
  const [theirs] = await listRecentTenantRuns(userB, "2030-01-02");
  expect([ours.status,ours.failedStep]).toEqual(["failed","abandoned"]);
  expect(theirs.status).toBe("running");
});
