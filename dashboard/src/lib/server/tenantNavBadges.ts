// Private badge counters for the same route shape as the legacy layout. No process cache.
import { userQuery } from "#lib/server/postgres.js";
import type { TenantId } from "$pipeline/db/tenant-id";

type Counts = { questions: number; skills: number; reports: number; runs: number };

export async function loadTenantNavCounts(user: TenantId): Promise<Counts> {
  const [counts] = await userQuery(user)<Counts>`
    SELECT
      (SELECT count(*) FROM public.questions q WHERE q.user_id = ${user} AND q.status = 'open')::int AS questions,
      (SELECT count(*) FROM public.skill_executions e WHERE e.user_id = ${user} AND e.status = 'pending')::int AS skills,
      (SELECT count(*) FROM public.daily_reports d
       WHERE d.user_id = ${user} AND NOT EXISTS (
         SELECT 1 FROM public.notification_reads n
         WHERE n.user_id = d.user_id AND n.notification_key = 'report:' || d.report_date::text
       ))::int AS reports,
      (SELECT count(*) FROM public.pipeline_runs r
       WHERE r.user_id = ${user}
         AND (r.status = 'failed' OR CASE WHEN jsonb_typeof(r.step_errors) = 'array'
             THEN jsonb_array_length(r.step_errors) > 0 ELSE false END)
         AND NOT EXISTS (
           SELECT 1 FROM public.notification_reads n
           WHERE n.user_id = r.user_id AND n.notification_key = 'run:' || r.id::text
         ))::int AS runs
  `;
  return counts ?? { questions: 0, skills: 0, reports: 0, runs: 0 };
}
