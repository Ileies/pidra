/**
 * The extraction shapes the detail page, the report's inline expansion and the offline mirror share.
 * Reads and ratings live in `tenantExtractions.ts`, scoped to one account.
 */

export { UUID_RE, parseIds } from "#lib/ids.js";

export interface ExtractedJson {
  headline?: string;
  key_claim?: string;
  topic_tags?: string[];
  entities?: string[];
  type?: string;
  urgency?: string;
  action_required?: string | null;
  deadline?: string | null;
  // A news desk story (`source_type = 'web_news'`); see NewsExtraction in src/news/validate.ts.
  desk?: string;
  context?: string;
  significance?: number;
  status?: "new" | "update";
  confidence?: "confirmed" | "reported" | "unconfirmed";
  region?: string;
  topic?: string;
  happened_at?: string;
  sources?: { publisher: string; title: string; url: string }[];
}

export interface ExtractionItem {
  id: string;
  sourceName: string | null;
  sourceType: string;
  receivedAt: string | null;
  rawContent: string | null;
  sender: string | null;
  receiver: string | null;
  novelty: string | null;
  relevanceScore: number | null;
  effectiveRelevance: number | null;
  rating: string | null;
  extracted: ExtractedJson | null;
}
