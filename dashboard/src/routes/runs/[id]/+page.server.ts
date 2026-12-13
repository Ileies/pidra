import { isUuid } from "$pipeline/util/ids";
import type { PageServerLoad } from "./$types";
import { error } from "@sveltejs/kit";
import { userQuery } from "#lib/server/postgres.js";
import { parseJsonb } from "#lib/jsonb.js";
import { requestUser } from "#lib/server/requestUser.js";
import { loadRun } from "#lib/server/runs.js";
import type { StepRow } from "#lib/runTrace.js";

/**
 * One pipeline run, broken down by step (`pipeline_run_steps`, written by `src/util/trace.ts`).
 *
 * Runs from before 2026-10-01 have no step rows: the page then shows what `pipeline_runs` and the
 * report hold (total time, status, token counts) and says so, instead of drawing an empty graph.
 * Online-only. `loadRun` comes from `$lib/server/runs.ts`; the page builds the span tree
 * with `$lib/runTrace.ts`.
 */

export const load: PageServerLoad = async ({ params, locals }) => {
  if (!isUuid(params.id)) error(404, "No such run");
  const user = requestUser(locals);

  const [run, stepRows] = await Promise.all([
    loadRun(user, params.id),
    userQuery(user)`
      SELECT
        id, parent_id, step, attempt, status, started_at, ended_at, duration_ms,
        tokens_in, tokens_out, ai_calls, search_calls, flex_retries, detail
      FROM public.pipeline_run_steps
      WHERE user_id = ${user} AND run_id = ${params.id}
      ORDER BY started_at, id
    `,
  ]);

  if (!run) error(404, "No such run");

  const iso = (value: unknown): string | null => (value == null ? null : new Date(value as string).toISOString());

  const steps: StepRow[] = stepRows.map((row) => ({
    id: row.id as string,
    parentId: (row.parent_id as string | null) ?? null,
    step: row.step as string,
    attempt: Number(row.attempt),
    status: row.status as string,
    startedAt: iso(row.started_at)!,
    endedAt: iso(row.ended_at),
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    tokensIn: Number(row.tokens_in),
    tokensOut: Number(row.tokens_out),
    aiCalls: Number(row.ai_calls),
    searchCalls: Number(row.search_calls),
    flexRetries: Number(row.flex_retries),
    detail: parseJsonb<Record<string, unknown> | null>(row.detail, null),
  }));

  return { run, steps };
};
