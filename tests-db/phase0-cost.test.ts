// Exercises the real Phase 0 aggregate and offline calculator with discontinuous report dates,
// repeats, a failed run, a deliberately private span label and incomplete telemetry.
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { addAccount, BRIDGE_OWNER_ID, useTestDatabase } from "./fixtures/database";
import { estimate } from "../scripts/phase0/cost";
import { requireTenantId } from "../src/db/tenant-id";

const database = await useTestDatabase();
const { sql } = database;
// After the database: src/db reads DATABASE_URL at import.
const { accountUsage } = await import("../scripts/phase0/usage");
const OWNER = requireTenantId(BRIDGE_OWNER_ID);
const OTHER = requireTenantId("33333333-3333-4333-8333-333333333333");
await addAccount(database, OTHER, "reader@example.test");
const rates = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, braveUsdPerThousand: 5 };
const read = async (user = OWNER) => await accountUsage(user) as any;

test("empty telemetry is not a zero-dollar price per briefing", async () => {
  const result = estimate(await read(), rates);
  expect(result.estimate_per_delivered_report_date_usd).toBeNull();
  expect(result.estimate_per_attempted_run_usd).toBeNull();
});

test("retries are counted; buckets do not leak raw step labels or multiply audio", async () => {
  const rows = await sql`
    INSERT INTO pipeline_runs (run_date, status, audio_cost_usd) VALUES
      ((now() AT TIME ZONE 'UTC')::date - 1, 'completed', 0.1),
      ((now() AT TIME ZONE 'UTC')::date - 1, 'completed', 0.0),
      ((now() AT TIME ZONE 'UTC')::date - 30, 'failed', 0.0),
      ((now() AT TIME ZONE 'UTC')::date - 31, 'completed', 100),
      ((now() AT TIME ZONE 'UTC')::date, 'completed', 100)
    RETURNING id`;
  const add = (run: string, label: string, n: number, status: string) => sql`
    INSERT INTO pipeline_run_steps (id, run_id, step, started_at, tokens_in, tokens_out, ai_calls, search_calls, status)
    VALUES (gen_random_uuid(), ${run}, ${label}, now(), ${n}, ${n}, 1, 1, ${status})`;
  for (const [label, n] of [["news:world", 50], ["news:field", 100], ["phase2", 150]] as const) {
    await add(rows[0].id, label, n, "ok");
  }
  await add(rows[2].id, "ingest:imap:private@example.test", 200, "failed");
  await sql`INSERT INTO model_usage (user_id, day, kind, calls, tokens_in, tokens_out) VALUES
    (${OWNER}, (now() AT TIME ZONE 'UTC')::date - 1, 'assistant', 3, 1000000, 0), (${OWNER}, (now() AT TIME ZONE 'UTC')::date - 2, 'assistant', 1, 0, 1000000),
    (${OWNER}, (now() AT TIME ZONE 'UTC')::date, 'assistant', 9, 9, 9), (${OTHER}, (now() AT TIME ZONE 'UTC')::date - 1, 'deepen', 1, 7, 7)`;
  await sql`INSERT INTO context_builder_runs (user_id, mode, status, started_at, sonnet_tokens_in, sonnet_tokens_out) VALUES
    (${OWNER}, 'full', 'completed', now() - interval '3 days', 2000000, 500000), (${OWNER}, 'update', 'completed', now() - interval '4 days', 0, 0)`;
  const raw = await read();
  expect(JSON.stringify(raw)).not.toContain("private@example.test");
  expect(raw.traced_work.potential_neutral_desks.input_tokens).toBe(50);
  expect(raw.traced_work.reader_work.input_tokens).toBe(100);
  expect(raw.traced_work.mixed_extraction.input_tokens).toBe(150);
  expect(raw.traced_work.other_unallocated.input_tokens).toBe(200);
  expect(raw.runs_without_trace).toBe(1);
  const result = estimate(raw, rates);
  expect(result.attempted_runs).toBe(3);
  expect(result.failed_runs).toBe(1);
  expect(result.delivered_report_dates).toBe(1);
  expect(result.measured_pipeline_estimate_usd).toBeCloseTo(0.1215, 6);
  expect(result.estimate_per_attempted_run_usd).toBeCloseTo(0.1215 / 3, 6);
  expect(result.estimate_per_delivered_report_date_usd).toBeCloseTo(0.1215, 6);
  expect(() => estimate(raw, { ...rates, inputUsdPerMillion: -1 })).toThrow();
  // Work outside a briefing is reported beside the per-briefing price, never inside it.
  expect(result.outside_briefings).toEqual([{ kind: "assistant", ai_calls: 4, input_tokens: 1000000, output_tokens: 1000000, text_usd: 3 }]);
  expect(result.context_builds).toEqual({ runs: 2, runs_without_tokens: 1, input_tokens: 2000000, output_tokens: 500000, text_usd: 3 });
  // Another account's report counts none of it.
  expect(await read(OTHER)).toMatchObject({ attempted_runs: 0, run_audio_estimate_usd: 0 });
  expect((await read(OTHER)).traced_work).toEqual({});
  expect((await read(OTHER)).outside_briefings).toEqual({ deepen: { ai_calls: 1, input_tokens: 7, output_tokens: 7 } });
});

test("operator entry point consumes only aggregate JSON and never prints malformed input", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pidra-cost-test."));
  const file = join(dir, "aggregate.json");
  const invoke = async () => {
    const proc = Bun.spawn([process.execPath, "run", "scripts/phase0/cost.ts", file, "1", "2", "5"],
      { stdout: "pipe", stderr: "pipe" });
    return Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  };
  try {
    await Bun.write(file, JSON.stringify([{ account: "owner", package: "owner", usage: await read() }]));
    const [exit, out] = await invoke();
    expect(exit).toBe(0);
    expect(JSON.parse(out)).toEqual([expect.objectContaining({ account: "owner", estimate_per_delivered_report_date_usd: expect.any(Number) })]);
    await Bun.write(file, JSON.stringify({ "private@example.test": "should-not-appear" }));
    const [invalid, badOut, badErr] = await invoke();
    expect(invalid).toBe(1);
    expect(badOut).toBe("");
    expect(badErr).not.toContain("private@example.test");
    expect(badErr).not.toContain("should-not-appear");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
