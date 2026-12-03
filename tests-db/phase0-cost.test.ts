// Exercises the real Phase 0 aggregate and offline calculator with discontinuous report dates,
// repeats, a failed run, a deliberately private span label and incomplete telemetry.
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { useTestDatabase } from "./fixtures/database";
import { estimate } from "../scripts/phase0/cost";

const { sql } = await useTestDatabase();
const query = await Bun.file(new URL("../scripts/phase0/usage-30d.sql", import.meta.url)).text();
const rates = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, braveUsdPerThousand: 5 };
const read = async () => {
  const [row] = await sql.begin(async (tx) => {
    await tx`SET TRANSACTION READ ONLY`;
    return tx.unsafe(query);
  });
  return typeof row.usage === "string" ? JSON.parse(row.usage) : row.usage;
};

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
  await sql`INSERT INTO brave_daily_usage (day,calls) VALUES ((now() AT TIME ZONE 'UTC')::date - 1,12)`;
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
  expect(result.brave_all_surfaces_calls_by_utc_usage_day).toBe(12);
  expect(result.measured_pipeline_estimate_usd).toBeCloseTo(0.1215, 6);
  expect(result.estimate_per_attempted_run_usd).toBeCloseTo(0.1215 / 3, 6);
  expect(result.estimate_per_delivered_report_date_usd).toBeCloseTo(0.1215, 6);
  expect(() => estimate(raw, { ...rates, inputUsdPerMillion: -1 })).toThrow();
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
    await Bun.write(file, JSON.stringify(await read()));
    const [exit, out] = await invoke();
    expect(exit).toBe(0);
    expect(JSON.parse(out)).toHaveProperty("estimate_per_delivered_report_date_usd");
    await Bun.write(file, JSON.stringify({ "private@example.test": "should-not-appear" }));
    const [invalid, badOut, badErr] = await invoke();
    expect(invalid).toBe(1);
    expect(badOut).toBe("");
    expect(badErr).not.toContain("private@example.test");
    expect(badErr).not.toContain("should-not-appear");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
