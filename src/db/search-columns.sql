-- Keyword search across the archive (dashboard/src/lib/server/search.ts).
-- Reference copy of DDL that is NOT in src/db/schema/: declared there, each generated tsvector
-- would come back in every `select()` row of its table. Applied by hand to the production database
-- (2026-09-12); the db test harness (scripts/lib/test-postgres.ts) applies this file after the
-- exported schema, and a fresh database needs it too, or /api/search fails with "column does not exist".
-- Idempotent: safe to run again.
--
-- Generated columns, not triggers and not application code: a stored tsvector derived by the
-- database cannot drift from the text it indexes.
--
-- `simple`, not `english`: the archive mixes German and English, and an English stemmer applied to
-- German text produces confidently wrong matches. `simple` gives exact word matching.

ALTER TABLE daily_reports
  ADD COLUMN IF NOT EXISTS search_tsv tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', coalesce(full_report, ''))) STORED;

ALTER TABLE extractions
  ADD COLUMN IF NOT EXISTS search_tsv tsvector
  GENERATED ALWAYS AS (
    to_tsvector(
      'simple',
      coalesce(extracted_json ->> 'headline', '') || ' ' ||
      coalesce(extracted_json ->> 'key_claim', '') || ' ' ||
      coalesce(extracted_json ->> 'action_required', '')
    )
  ) STORED;

ALTER TABLE notes
  ADD COLUMN IF NOT EXISTS search_tsv tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', coalesce(content, ''))) STORED;

CREATE INDEX IF NOT EXISTS daily_reports_search_idx ON daily_reports USING GIN (search_tsv);
CREATE INDEX IF NOT EXISTS extractions_search_idx ON extractions USING GIN (search_tsv);
CREATE INDEX IF NOT EXISTS notes_search_idx ON notes USING GIN (search_tsv);

-- Also not expressible in the Drizzle schema: `ON DELETE SET NULL (column)` on the three composite
-- owner foreign keys (migration 0004). drizzle-kit exports a plain `SET NULL`, which would also null
-- the NOT NULL `user_id`. A migrated database already has them; this makes an exported one match.
DO $setnull$
DECLARE fk record;
BEGIN
  FOR fk IN
    SELECT * FROM (VALUES
      ('note_revisions', 'note_revisions_skill_execution_id_owner_fk', 'skill_execution_id', 'skill_executions'),
      ('note_revisions', 'note_revisions_conversation_id_owner_fk', 'conversation_id', 'chat_conversations'),
      ('report_actions', 'report_actions_skill_execution_id_owner_fk', 'skill_execution_id', 'skill_executions')
    ) AS v(child, name, col, parent)
  LOOP
    IF NOT EXISTS (SELECT FROM pg_constraint c WHERE c.conname = fk.name AND c.confdelsetcols IS NOT NULL) THEN
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', fk.child, fk.name);
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (user_id, %I) REFERENCES %I (user_id, id) ON DELETE SET NULL (%I)',
        fk.child, fk.name, fk.col, fk.parent, fk.col);
    END IF;
  END LOOP;
END
$setnull$;
