import { loadTenantExtractions } from "#lib/server/tenantExtractions.js";
// Staged full tenant snapshot. No live route or shared server cache uses this yet.
import { userQuery } from "#lib/server/postgres.js";
import { collectRefIds, renderReport } from "#lib/server/reports.js";
import { resolveTenantReportRefs } from "#lib/server/tenantReportRefs.js";
import { parseJsonb } from "#lib/jsonb.js";
import type { MirroredReport } from "#lib/mirror/types.js";
import { entriesOf, type ActionPreview, type ActionStatus, type QuickAction, type ReportJson } from "#lib/report/types.js";
import { ingestFailures, withoutDetail, type StepAttempt } from "#lib/pipeline.js";
import { reportNotificationKey } from "#lib/server/notifications.js";
import { tenantReferenceStores } from "./tenantSnapshotRefs.js";
import type { NoteRow } from "#lib/notes/api.js";
import { PROFILE_HEADER, profileMatchesVerifiedUser } from "#lib/offline/profile-transport.js";
import type { TenantId } from "$pipeline/db/tenant-id";

type ReportRow = {
  report_date: string;
  full_report: string | null;
  report_json: unknown;
  short_summary: string | null;
  item_count: number | null;
  items_included: number | null;
  items_filtered: number | null;
  tokens_in: number | null;
  tokens_out: number | null;
  ai_calls: number | null;
  web_searches_run: number | null;
  created_at: string | null;
};

const REPORT_LIMIT = 60;

type RunRow = {
  run_date: string;
  status: "running" | "completed" | "failed";
  failed_step: string | null;
  started_at: string | null;
  completed_at: string | null;
  duration_ms: number | null;
  step_errors: unknown;
};

type ActionRow = {
  id: string;
  run_date: string;
  status: ActionStatus;
  preview: unknown;
  reason: string | null;
  source_ids: string[] | null;
};

async function reportMetadata(user: TenantId, dates: string[]) {
  if (!dates.length) return { runs: [] as RunRow[], actions: [] as ActionRow[], reads: [] as { report_date: string; read_at: string }[] };
  const [runs, actions, reads] = await Promise.all([
    userQuery(user)<RunRow>`
      SELECT DISTINCT ON (run_date) run_date::text, status, failed_step, started_at,
             completed_at, duration_ms, step_errors
      FROM public.pipeline_runs WHERE user_id = ${user} AND run_date::text = ANY(${dates})
      ORDER BY run_date, started_at DESC NULLS LAST, id DESC
    `,
    userQuery(user)<ActionRow>`
      SELECT id, run_date::text, status, preview, reason, source_extraction_ids::text[] AS source_ids
      FROM public.report_actions WHERE user_id = ${user} AND run_date::text = ANY(${dates})
        AND status IN ('proposed', 'running', 'done', 'failed', 'queued')
      ORDER BY created_at, id
    `,
    userQuery(user)<{ report_date: string; read_at: string }>`
      SELECT substring(notification_key from 8) AS report_date, read_at
      FROM public.notification_reads WHERE user_id = ${user} AND notification_key = ANY(${dates.map(reportNotificationKey)})
    `,
  ]);
  return { runs, actions, reads };
}

/** Owner comes from the authenticated session, never from a query parameter or client identity tag. */
export async function assembleTenantSnapshot(user: TenantId) {
  const [reportRows, notes, referenceStores] = await Promise.all([
    userQuery(user)<ReportRow>`
      SELECT report_date::text, full_report, report_json, short_summary, item_count, items_included,
             items_filtered, tokens_in, tokens_out, ai_calls, web_searches_run, created_at
      FROM public.daily_reports
      WHERE user_id = ${user}
      ORDER BY report_date DESC LIMIT ${REPORT_LIMIT}
    `,
    userQuery(user)<NoteRow>`
      SELECT n.id, n.content, n.scope, n.created_at, n.updated_at::text AS updated_at, n.expires_at, n.created_by,
             n.updated_by, n.deleted_at, n.source_key, n.steps, n.applies_to, n.active_from,
             (SELECT count(*) FROM public.note_revisions r WHERE r.user_id = n.user_id AND r.note_id = n.id)::int AS revision_count,
             (SELECT count(*) FROM public.note_loads l WHERE l.user_id = n.user_id AND l.note_id = n.id)::int AS load_count,
             (SELECT max(l.run_date) FROM public.note_loads l WHERE l.user_id = n.user_id AND l.note_id = n.id)::text AS last_loaded_on
      FROM public.notes n
      WHERE n.user_id = ${user}
      ORDER BY n.created_at DESC, n.id DESC LIMIT 500
    `,
    tenantReferenceStores(user),
  ]);
  const meta = await reportMetadata(user, reportRows.map((row) => row.report_date));
  const parsed = reportRows.map((row) => ({ row, json: parseJsonb<ReportJson | null>(row.report_json, null) }));
  const candidates = [
    ...parsed.flatMap(({ row, json }) => collectRefIds(json, row.full_report)),
    ...meta.actions.flatMap((action) => action.source_ids ?? []),
  ];
  const checkedIds = await resolveTenantReportRefs(user, candidates);
  const extractions = await loadTenantExtractions(user, [...new Set([...checkedIds].map((id) => id.toLowerCase()))]);
  const storedIds = new Set(extractions.map((item) => item.id));
  const validIds = new Set([...checkedIds].filter((id) => storedIds.has(id.toLowerCase())));
  const ratings = new Map(extractions.flatMap((e) => e.rating ? [[e.id, e.rating]] : []));
  const runByDate = new Map(meta.runs.map((r) => [r.run_date, r]));
  const readAt = new Map(meta.reads.map((r) => [r.report_date, new Date(r.read_at).toISOString()]));
  const actionsByDate = new Map<string, QuickAction[]>();
  for (const action of meta.actions) {
    const list = actionsByDate.get(action.run_date) ?? [];
    list.push({
      id: action.id, reason: action.reason, status: action.status,
      preview: parseJsonb<ActionPreview>(action.preview, { kind:"add_todo", title:"", due:null, notes:null }),
      sourceIds: (action.source_ids ?? []).filter((id) => validIds.has(id)),
    });
    actionsByDate.set(action.run_date, list);
  }
  const reports = parsed.map(({ row, json }): MirroredReport => {
    const run = runByDate.get(row.report_date);
    const rendered = renderReport({ fullReport: row.full_report, reportJson: json, date: row.report_date, validIds });
    const referenced = rendered.structured ? entriesOf(rendered.structured).flatMap((entry) => entry.refIds) : [];
    return {
      id: row.report_date, date: row.report_date,
      report: {
        shortSummary: row.short_summary, itemCount: row.item_count, itemsIncluded: row.items_included,
        itemsFiltered: row.items_filtered, tokensIn: row.tokens_in, tokensOut: row.tokens_out,
        aiCalls: row.ai_calls, webSearchesRun: row.web_searches_run, createdAt: row.created_at,
      },
      ...rendered,
      pipelineRun: run ? {
        status: run.status, failedStep: run.failed_step, startedAt: run.started_at,
        completedAt: run.completed_at, durationMs: run.duration_ms,
      } : null,
      ingestFailures: withoutDetail(ingestFailures(parseJsonb<StepAttempt[]>(run?.step_errors, []))),
      ratings: Object.fromEntries(referenced.flatMap((id) => ratings.has(id.toLowerCase()) ? [[id, ratings.get(id.toLowerCase())!]] : [])),
      readAt: readAt.get(row.report_date) ?? null,
      actions: actionsByDate.get(row.report_date) ?? [],
    };
  });
  return { reports, notes, extractions, ...referenceStores };
}

/** Authenticated full response for the offline profile pilot. Stale identity gets nothing. */
export async function tenantSnapshotResponse(request: Request, verified: TenantId | null): Promise<Response> {
  const headers = { "cache-control": "private, no-store", "x-pidra": "1" };
  if (!verified) return Response.json({ error: "unauthorized" }, { status: 401, headers });
  if (!profileMatchesVerifiedUser(request.headers, verified)) {
    return Response.json({ error: "profile_changed" }, { status: 409, headers });
  }
  return Response.json(await assembleTenantSnapshot(verified), { headers: { ...headers, [PROFILE_HEADER]: verified } });
}
