-- Phase 1: carry the manual archive-search schema into the migration manifest.
-- Keep the older search indexes on this additive step; removal is not needed for isolation.
-- Composite GIN narrows candidates by authenticated account and ordinary text relevance, with
-- the application's explicit account predicate and FORCE RLS still required for isolation.

ALTER TABLE public.daily_reports
  ADD COLUMN IF NOT EXISTS search_tsv tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', coalesce(full_report, ''))) STORED;

ALTER TABLE public.extractions
  ADD COLUMN IF NOT EXISTS search_tsv tsvector
  GENERATED ALWAYS AS (
    to_tsvector(
      'simple',
      coalesce(extracted_json ->> 'headline', '') || ' ' ||
      coalesce(extracted_json ->> 'key_claim', '') || ' ' ||
      coalesce(extracted_json ->> 'action_required', '')
    )
  ) STORED;

ALTER TABLE public.notes
  ADD COLUMN IF NOT EXISTS search_tsv tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', coalesce(content, ''))) STORED;

CREATE EXTENSION IF NOT EXISTS btree_gin WITH SCHEMA public;

CREATE INDEX IF NOT EXISTS daily_reports_tenant_search_idx
  ON public.daily_reports USING GIN (user_id, search_tsv);
CREATE INDEX IF NOT EXISTS extractions_tenant_search_idx
  ON public.extractions USING GIN (user_id, search_tsv);
CREATE INDEX IF NOT EXISTS notes_tenant_search_idx
  ON public.notes USING GIN (user_id, search_tsv) WHERE deleted_at IS NULL;
