// Flight/readiness signal only. Keep exception messages and stacks out of this browser endpoint.
import type { TenantId } from "$pipeline/db/tenant-id";
import { userQuery } from "#lib/server/postgres.js";

const SAFE_STEPS = new Set(["briefing", "ingest", "news", "phase1", "phase2", "phase3", "phase4", "phase5", "phase6"]);
const RUN_STATES = new Set(["running", "completed", "failed"]);

type StatusRow = {
  has_report: boolean;
  status: string | null;
  failed_step: string | null;
  started_at: Date | null;
  duration_ms: number | null;
};

export async function loadTenantPipelineStatus(user: TenantId, date: string) {
  // One short read: the run and existence signal must come from the same database snapshot.
  const [row] = await userQuery(user)<StatusRow>`
    SELECT EXISTS (
      SELECT 1 FROM public.daily_reports d
      WHERE d.user_id = ${user} AND d.report_date = ${date}::date
    ) AS has_report, r.status, r.failed_step, r.started_at, r.duration_ms
    FROM (VALUES (1)) AS observed(one)
    LEFT JOIN LATERAL (
      SELECT status, failed_step, started_at, duration_ms
      FROM public.pipeline_runs
      WHERE user_id = ${user} AND run_date = ${date}::date
      ORDER BY started_at DESC NULLS LAST, id DESC LIMIT 1
    ) r ON true
  `;
  return {
    hasReport: row?.has_report === true,
    run: row?.status && RUN_STATES.has(row.status) ? {
      status: row.status,
      failedStep: row.failed_step && SAFE_STEPS.has(row.failed_step) ? row.failed_step : null,
      startedAt: row.started_at?.toISOString() ?? null,
      durationMs: row.duration_ms,
      stepErrors: [],
    } : null,
  };
}
