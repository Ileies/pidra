import { userQuery } from "#lib/server/postgres.js";
import { parseJsonb } from "#lib/jsonb.js";
import { MIRROR_DAYS, type SnapshotStores } from "#lib/server/snapshotCache.js";
import { collectRefIds, renderReport } from "#lib/server/reports.js";
import { resolveTenantReportRefs } from "#lib/server/tenantReportRefs.js";
import { loadTenantExtractions } from "#lib/server/tenantExtractions.js";
import { loadTenantHarvestDocument } from "#lib/server/contextHarvest.js";
import { reportNotificationKey } from "#lib/server/notifications.js";
import { ingestFailures, withoutDetail, type StepAttempt } from "#lib/pipeline.js";
import { entriesOf, type ActionPreview, type ActionStatus, type QuickAction, type ReportJson } from "#lib/report/types.js";
import type { MirroredContact, MirroredCorrection, MirroredReport, MirroredTopic } from "#lib/mirror/types.js";
import type { NoteRow } from "#lib/notes/api.js";
import type { MirroredContextDoc } from "#lib/offline/repo.js";
import type { TenantId } from "$pipeline/db/tenant-id";

/**
 * Assembles one account's full offline snapshot (`assemble(user)`, one array of rows per mirror
 * store; cached and diffed per account by `snapshotCache.ts`, served by `/api/offline/snapshot`).
 * Row types: lib/mirror/types.ts; the client mirror stores are `MIRROR_STORES` in
 * `lib/offline/db.ts`, so a new store needs all three, plus the fingerprint in `snapshotCache.ts`.
 * Every query reuses the helpers the live pages call, so the mirror never renders differently from
 * the online path. `user` is the session's account, never a request value.
 *
 * Never in the payload: `raw_items.raw_content` (`loadTenantExtractions` selects no body),
 * chat_messages, skill_executions, push_subscriptions, or pipeline_runs.step_errors. The only thing
 * derived from `step_errors` is `ingestFailures`, reduced by `withoutDetail` to a source name and a
 * fixed kind, so no error text crosses. This is the choke point: the report page reads only the mirror.
 */

interface ReportRow {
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
}

interface RunRow {
  run_date: string;
  status: "running" | "completed" | "failed";
  failed_step: string | null;
  started_at: string | null;
  completed_at: string | null;
  duration_ms: number | null;
  step_errors: unknown;
}

interface ActionRow {
  id: string;
  run_date: string;
  status: ActionStatus;
  preview: unknown;
  reason: string | null;
  source_ids: string[] | null;
}

async function reportMetadata(user: TenantId, dates: string[]) {
  if (!dates.length) return { runs: [] as RunRow[], actions: [] as ActionRow[], reads: [] as { report_date: string; read_at: string }[] };
  const [runs, actions, reads] = await Promise.all([
    // Newest run per date only: the report is what the last attempt produced, so only its
    // failures explain it (earlier attempts are history, shown on `/runs`).
    userQuery(user)<RunRow>`
      SELECT DISTINCT ON (run_date) run_date::text, status, failed_step, started_at,
             completed_at, duration_ms, step_errors
      FROM public.pipeline_runs WHERE user_id = ${user} AND run_date::text = ANY(${dates})
      ORDER BY run_date, started_at DESC NULLS LAST, id DESC
    `,
    // No `status_detail`: on a failed action it is an error message, which stays on the server
    // like `step_errors` does.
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

// Queries below alias columns to match the mirror types (snake_case where the type is snake_case,
// camelCase where camelCase) so rows go in as they come out; `coalesce` supplies defaults.

async function buildNotes(user: TenantId) {
  return userQuery(user)<NoteRow>`
    SELECT
      n.id, n.content, n.scope, n.created_at, n.updated_at, n.expires_at,
      n.created_by, n.updated_by, n.deleted_at, n.source_key,
      n.steps, n.applies_to, n.active_from,
      (SELECT count(*) FROM public.note_revisions r WHERE r.user_id = n.user_id AND r.note_id = n.id)::int AS revision_count,
      (SELECT count(*) FROM public.note_loads l WHERE l.user_id = n.user_id AND l.note_id = n.id)::int AS load_count,
      (SELECT max(l.run_date) FROM public.note_loads l WHERE l.user_id = n.user_id AND l.note_id = n.id)::text AS last_loaded_on
    FROM public.notes n
    WHERE n.user_id = ${user}
    ORDER BY n.created_at DESC, n.id DESC
    LIMIT 500
  `;
}

async function buildCorrections(user: TenantId) {
  return userQuery(user)<MirroredCorrection>`
    SELECT id, target_kind, target_key, operation, statement, supersedes_text, rationale, source, created_at
    FROM public.context_corrections
    WHERE user_id = ${user} AND status = 'active'
    ORDER BY created_at DESC, id DESC
  `;
}

async function buildContextCounts(user: TenantId) {
  const [counts] = await userQuery(user)<MirroredContextDoc["counts"]>`
    SELECT
      (SELECT count(*) FROM public.contacts WHERE user_id = ${user} AND removed_at IS NULL)::int AS contacts,
      (SELECT count(*) FROM public.context_builder_indexed_items
        WHERE user_id = ${user} AND source = 'email')::int                              AS indexed_email,
      (SELECT count(*) FROM public.context_builder_indexed_items
        WHERE user_id = ${user} AND source = 'keep')::int                               AS indexed_keep
  `;
  return counts;
}

// Reference tables are mirrored whole (well under 100 kB on 2026-09-25, slow-moving).

async function buildContacts(user: TenantId) {
  return userQuery(user)<MirroredContact>`
    SELECT id, identifier, name, relationship, coalesce(priority, 'normal') AS priority,
           context_notes AS "contextNotes", first_seen::text AS "firstSeen", updated_at AS "updatedAt",
           coalesce(locked, false) AS locked, coalesce(email_count, 0) AS "emailCount"
    FROM public.contacts
    WHERE user_id = ${user} AND removed_at IS NULL
    ORDER BY id
  `;
}

async function buildTopics(user: TenantId) {
  return userQuery(user)<MirroredTopic>`
    SELECT id, headline, domain, running_summary AS "runningSummary", first_seen::text AS "firstSeen",
           last_updated::text AS "lastUpdated", coalesce(status, 'active') AS status,
           coalesce(update_count, 1) AS "updateCount", coalesce(sources, '{}') AS sources
    FROM public.active_topics
    WHERE user_id = ${user}
    ORDER BY id
  `;
}

export async function assemble(user: TenantId): Promise<SnapshotStores> {
  const [reportRows, notes, corrections, counts, harvest, contacts, topics] = await Promise.all([
    userQuery(user)<ReportRow>`
      SELECT report_date::text, full_report, report_json, short_summary, item_count, items_included,
             items_filtered, tokens_in, tokens_out, ai_calls, web_searches_run, created_at
      FROM public.daily_reports
      WHERE user_id = ${user}
      ORDER BY report_date DESC LIMIT ${MIRROR_DAYS}
    `,
    buildNotes(user),
    buildCorrections(user),
    buildContextCounts(user),
    loadTenantHarvestDocument(user),
    buildContacts(user),
    buildTopics(user),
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
      preview: parseJsonb<ActionPreview>(action.preview, { kind: "add_todo", title: "", due: null, notes: null }),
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
      // `withoutDetail` is the boundary: the raw attempt text stays on the server, the source and
      // the kind of failure cross.
      ingestFailures: withoutDetail(ingestFailures(parseJsonb<StepAttempt[]>(run?.step_errors, []))),
      ratings: Object.fromEntries(referenced.flatMap((id) => ratings.has(id.toLowerCase()) ? [[id, ratings.get(id.toLowerCase())!]] : [])),
      readAt: readAt.get(row.report_date) ?? null,
      actions: actionsByDate.get(row.report_date) ?? [],
    };
  });

  const contextDoc = {
    id: "current",
    run: harvest.run,
    doc: harvest.doc,
    skipped: harvest.skipped,
    // Same rows as the `corrections` store; the page reads one entry instead of two stores.
    corrections,
    counts,
  };

  // `contextDoc` is a one-row store so every store is `Keyed[]` and diffs alike.
  return {
    reports,
    extractions,
    notes,
    corrections,
    contextDoc: [contextDoc],
    contacts,
    topics,
  };
}
