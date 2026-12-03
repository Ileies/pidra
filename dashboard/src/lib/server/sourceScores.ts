import { daysAgo } from "$pipeline/util/time";
import { userQuery } from "#lib/server/postgres.js";
import type { TenantId } from "$pipeline/db/tenant-id";

// Read-only view of `source_daily_scores`, written by the pipeline (`/sources`, online-only).
export interface DailyScore {
  sourceName: string;
  runDate: string;
  itemsReceived: number;
  itemsIncluded: number;
  avgRelevance: number | null;
  avgEffectiveRelevance: number | null;
  includeRate: number | null;
  compositeScore: number | null;
}

/** The last 30 days of per-day scores, newest first: one source's, or every source's. */
export function recentDailyScores(user: TenantId, sourceName?: string): Promise<DailyScore[]> {
  return userQuery(user)<DailyScore>`
    SELECT source_name AS "sourceName", run_date::text AS "runDate",
           items_received AS "itemsReceived", items_included AS "itemsIncluded",
           avg_relevance AS "avgRelevance", avg_effective_relevance AS "avgEffectiveRelevance",
           include_rate AS "includeRate", composite_score AS "compositeScore"
    FROM public.source_daily_scores
    WHERE user_id = ${user} AND run_date >= ${daysAgo(30)}
      AND (${sourceName ?? null}::text IS NULL OR source_name = ${sourceName ?? null})
    ORDER BY run_date DESC
  `;
}
