// Phase 1 reads private sources only: neither a shared row nor an ID supplies account identity.
import { serializableUserQuery, userQuery } from "#lib/server/postgres.js";
import { parseJsonb } from "#lib/jsonb.js";
import { tidyRawContent } from "#lib/mail.js";
import type { ExtractionItem, ExtractedJson } from "#lib/server/extractions.js";
import type { TenantId } from "$pipeline/db/tenant-id";

interface ItemRow {
  id: string;
  source_name: string | null;
  source_type: string;
  received_at: string | null;
  sender: string | null;
  account_id: string | null;
  novelty: string | null;
  relevance_score: number | null;
  effective_relevance: number | null;
  extracted_json: unknown;
}

export async function loadTenantExtractions(user: TenantId, ids: string[]): Promise<ExtractionItem[]> {
  if (!ids.length) return [];
  const [rows, ratings] = await Promise.all([
    userQuery(user)<ItemRow>`
      SELECT e.id, e.extracted_json, e.relevance_score, e.effective_relevance, e.novelty,
             r.source_type, r.source_name, r.account_id, r.received_at,
             substring(split_part(replace(r.raw_content, chr(13), ''), chr(10)||chr(10), 1)
               from '(?n)^From:[[:blank:]]*([^[:cntrl:]]+)') AS sender
      FROM public.extractions e
      JOIN public.raw_items r ON r.id = e.raw_item_id AND r.user_id = e.user_id
      WHERE e.user_id = ${user} AND e.id = ANY(${ids}::uuid[])
      ORDER BY e.effective_relevance DESC NULLS LAST, e.id
    `,
    userQuery(user)<{ extraction_id: string; event_type: string }>`
      SELECT DISTINCT ON (extraction_id) extraction_id,event_type
      FROM public.feedback_events
      WHERE user_id = ${user} AND extraction_id = ANY(${ids}::uuid[])
        AND event_type IN ('explicit_plus', 'explicit_minus')
      ORDER BY extraction_id, created_at DESC NULLS LAST, id DESC
    `,
  ]);
  const rated = new Map(ratings.map((row) => [row.extraction_id,row.event_type]));
  return rows.map((row) => ({
    id: row.id, sourceName: row.source_name, sourceType: row.source_type, receivedAt: row.received_at,
    sender: row.sender?.trim() || null, receiver: row.account_id, novelty: row.novelty,
    relevanceScore: row.relevance_score, effectiveRelevance: row.effective_relevance,
    rating: rated.get(row.id) ?? null, rawContent: null,
    extracted: parseJsonb<ExtractedJson | null>(row.extracted_json, null),
  }));
}

export async function loadTenantRawContent(user: TenantId, id: string) {
  const [row] = await userQuery(user)<{ raw_content: string | null }>`
    SELECT r.raw_content
    FROM public.extractions e
    JOIN public.raw_items r ON r.id = e.raw_item_id AND r.user_id = e.user_id
    WHERE e.user_id = ${user} AND e.id = ${id}
  `;
  // A same-owner source whose stored body is NULL still exists; keep the legacy 200/null contract.
  return row === undefined ? null : { rawContent: tidyRawContent(row.raw_content) };
}

/** Replace the owned extraction's explicit rating without touching old or other event types.
 * Concurrent calls serialize (including two first ratings, when no prior rating can be locked).
 * No historical cleanup or uniqueness assumption is needed.
 */
export async function rateTenantExtraction(user: TenantId, extractionId: string, signal: "1" | "-1") {
  const eventType = signal === "1" ? "explicit_plus" : "explicit_minus";
  for (let attempt = 0; ; attempt++) {
    try {
      const [rated] = await serializableUserQuery(user)<{ event_type: string }>`
        WITH target AS (
          SELECT id, user_id FROM public.extractions WHERE user_id = ${user} AND id = ${extractionId}
        ), removed AS (
          DELETE FROM public.feedback_events f USING target t
          WHERE f.user_id = ${user} AND f.user_id = t.user_id AND f.extraction_id = t.id
            AND f.event_type IN ('explicit_plus', 'explicit_minus')
        )
        INSERT INTO public.feedback_events (user_id, extraction_id, event_type, signal_value)
        SELECT user_id, id, ${eventType}, ${Number(signal)} FROM target
        RETURNING event_type
      `;
      return rated?.event_type ?? null;
    } catch (error) {
      const state = (error as { code?: string }).code;
      if (state === "23503") return null; // The extraction was replaced while rating it.
      if (state !== "40001" || attempt === 11) throw error;
      // The transaction is already closed, so contention backoff never holds a connection.
      await new Promise((resolve) => setTimeout(resolve, Math.min(8 * 2 ** attempt, 100) + Math.random() * 20));
    }
  }
}
