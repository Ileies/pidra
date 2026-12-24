import { userQuery } from "#lib/server/postgres.js";
import { parseJsonb } from "#lib/jsonb.js";
import type { StepAttempt } from "#lib/pipeline.js";
import type { TenantId } from "$pipeline/db/tenant-id";

/** One `pipeline_runs` row with the report's counts joined on the date, as `/runs` and `/runs/[id]` both show it. */
export interface RunSummary {
  id: string;
  runDate: string;
  status: string;
  failedStep: string | null;
  stepErrors: StepAttempt[];
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  itemsIncluded: number | null;
  /** Whether that day has a report: a day without one has no page to link to. */
  hasReport: boolean;
  /** Estimated USD spent speaking the report, already priced when stored (`src/audio/cost.ts`); 0 when never played. */
  audioCostUsd: number;
}

/** The newest 90 runs with their report's counts and whether each is an unreviewed issue (a failed or
 *  degraded run with no `notification_reads` row), for `/runs`. */
export async function loadRuns(user: TenantId): Promise<(RunSummary & { unreviewed: boolean })[]> {
  const rows = await userQuery(user)`
    SELECT
      r.id, r.run_date::text AS run_date, r.status, r.failed_step, r.step_errors,
      r.started_at, r.completed_at, r.duration_ms, r.audio_cost_usd,
      d.tokens_in, d.tokens_out, d.items_included, d.report_date IS NOT NULL AS has_report,
      (n.notification_key IS NULL
        AND (r.status = 'failed' OR COALESCE(jsonb_array_length(r.step_errors), 0) > 0)) AS unreviewed
    FROM public.pipeline_runs r
    LEFT JOIN public.daily_reports d ON d.user_id = r.user_id AND d.report_date = r.run_date
    LEFT JOIN public.notification_reads n ON n.user_id = r.user_id AND n.notification_key = 'run:' || r.id::text
    WHERE r.user_id = ${user}
    ORDER BY r.started_at DESC, r.id DESC
    LIMIT 90
  `;
  return rows.map((row) => ({ ...mapRun(row), unreviewed: row.unreviewed === true }));
}

/** One run with its report's counts, or null. */
export async function loadRun(user: TenantId, id: string): Promise<RunSummary | null> {
  const [row] = await userQuery(user)`
    SELECT
      r.id, r.run_date::text AS run_date, r.status, r.failed_step, r.step_errors,
      r.started_at, r.completed_at, r.duration_ms, r.audio_cost_usd,
      d.tokens_in, d.tokens_out, d.items_included, d.report_date IS NOT NULL AS has_report
    FROM public.pipeline_runs r
    LEFT JOIN public.daily_reports d ON d.user_id = r.user_id AND d.report_date = r.run_date
    WHERE r.user_id = ${user} AND r.id = ${id}
  `;
  return row ? mapRun(row) : null;
}

const iso = (value: unknown): string | null => (value == null ? null : new Date(value as string).toISOString());
const num = (value: unknown): number | null => (value == null ? null : Number(value));

export function mapRun(row: Record<string, unknown>): RunSummary {
  return {
    id: row.id as string,
    runDate: row.run_date as string,
    status: row.status as string,
    failedStep: (row.failed_step as string | null) ?? null,
    stepErrors: parseJsonb<StepAttempt[]>(row.step_errors, []),
    startedAt: iso(row.started_at),
    completedAt: iso(row.completed_at),
    durationMs: num(row.duration_ms),
    tokensIn: num(row.tokens_in),
    tokensOut: num(row.tokens_out),
    itemsIncluded: num(row.items_included),
    hasReport: row.has_report === true,
    audioCostUsd: num(row.audio_cost_usd) ?? 0,
  };
}
