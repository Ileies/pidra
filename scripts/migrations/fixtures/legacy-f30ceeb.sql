-- DATA-FREE LEGACY FIXTURE. Never apply this to an existing installation.
-- Generated from src/db/schema/index.ts at f30ceeb2cce0dade4c468fdae2d89cd105ea1e11
-- with the pinned drizzle-kit export; followed by that revision’s search-columns.sql.
CREATE TABLE "active_topics" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"headline" text NOT NULL,
	"domain" text NOT NULL,
	"running_summary" text,
	"first_seen" date NOT NULL,
	"last_updated" date NOT NULL,
	"status" text DEFAULT 'active',
	"importance" text DEFAULT 'normal',
	"update_count" integer DEFAULT 1,
	"sources" text[]
);

CREATE TABLE "auth_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"credential_id" text NOT NULL UNIQUE,
	"rp_id" text NOT NULL,
	"public_key" text NOT NULL,
	"counter" integer DEFAULT 0 NOT NULL,
	"device_label" text,
	"transports" jsonb,
	"created_at" timestamp with time zone DEFAULT now(),
	"last_used_at" timestamp with time zone
);

CREATE TABLE "auth_pin" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"pin_hash" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "auth_sessions" (
	"id" text PRIMARY KEY,
	"created_at" timestamp with time zone DEFAULT now(),
	"expires_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone,
	"user_agent" text
);

CREATE TABLE "brave_daily_usage" (
	"day" date PRIMARY KEY,
	"calls" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "brave_daily_usage_calls_range" CHECK ("calls" BETWEEN 0 AND 30)
);

CREATE TABLE "chat_conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"title" text,
	"surface" text,
	"origin" text,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "chat_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"conversation_id" uuid NOT NULL,
	"role" text NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"tool_calls" jsonb,
	"page_context" jsonb,
	"created_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "contacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"identifier" text NOT NULL UNIQUE,
	"name" text,
	"relationship" text,
	"priority" text DEFAULT 'normal',
	"context_notes" text,
	"first_seen" date DEFAULT CURRENT_DATE,
	"updated_at" timestamp with time zone DEFAULT now(),
	"locked" boolean DEFAULT false,
	"removed_at" timestamp with time zone,
	"email_count" integer DEFAULT 0,
	"categories" text[] DEFAULT '{}'::text[],
	"action_count" integer DEFAULT 0,
	CONSTRAINT "contacts_identifier_email_like" CHECK ("identifier" LIKE '%@%.%')
);

CREATE TABLE "context_builder_indexed_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"run_id" uuid,
	"source" text NOT NULL,
	"item_id" text NOT NULL,
	"data" jsonb,
	"indexed_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "cb_indexed_source_item" UNIQUE("source","item_id")
);

CREATE TABLE "context_builder_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"mode" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now(),
	"completed_at" timestamp with time zone,
	"items_indexed" integer DEFAULT 0,
	"items_skipped" integer DEFAULT 0,
	"sonnet_tokens_in" integer DEFAULT 0,
	"sonnet_tokens_out" integer DEFAULT 0,
	"output_path" text,
	"document" jsonb,
	"error_log" jsonb
);

CREATE TABLE "context_corrections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"target_kind" text NOT NULL,
	"target_key" text NOT NULL,
	"operation" text NOT NULL,
	"statement" text NOT NULL,
	"supersedes_text" text,
	"rationale" text,
	"previous_state" jsonb,
	"source" text DEFAULT 'chat' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"conversation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now(),
	"reverted_at" timestamp with time zone
);

CREATE TABLE "daily_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"report_date" date NOT NULL UNIQUE,
	"full_report" text,
	"report_json" jsonb,
	"short_summary" text,
	"item_count" integer,
	"items_included" integer,
	"items_filtered" integer,
	"tokens_in" integer,
	"tokens_out" integer,
	"ai_calls" integer,
	"web_searches_run" integer,
	"question_gate_fired" boolean DEFAULT false,
	"created_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "disabled_skills" (
	"skill_name" text PRIMARY KEY,
	"disabled_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "email_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"label" text NOT NULL,
	"host" text NOT NULL,
	"account_user" text NOT NULL,
	"password" text NOT NULL,
	"folder" text DEFAULT 'INBOX' NOT NULL,
	"is_news_account" boolean DEFAULT false NOT NULL,
	"custom_instructions" text,
	"aliases" jsonb,
	"ignore" jsonb,
	"smtp_host" text,
	"smtp_port" integer,
	"smtp_secure" boolean,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "enabled_skills" (
	"skill_name" text PRIMARY KEY,
	"enabled_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "extractions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"raw_item_id" uuid,
	"run_date" date NOT NULL,
	"extracted_json" jsonb,
	"relevance_score" integer,
	"effective_relevance" real,
	"novelty" text,
	"unknown_context" boolean DEFAULT false,
	"question_for_user" text,
	"included_in_report" boolean DEFAULT false,
	"revealed_relevance" integer,
	"ai_failed" boolean DEFAULT false,
	"gate_passed" boolean,
	"gate_reason" text,
	"gate_detail" jsonb,
	"synthesis_handoff" text,
	"synthesis_order" integer,
	"created_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "feedback_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"extraction_id" uuid,
	"event_type" text,
	"signal_value" integer,
	"created_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "ingest_drops" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"run_date" date NOT NULL,
	"account_id" text,
	"source_type" text,
	"source_name" text,
	"message_id" text,
	"subject" text,
	"sender" text,
	"received_at" timestamp with time zone,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "jev_decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"run_id" uuid NOT NULL,
	"task" text NOT NULL,
	"subject_key" text NOT NULL,
	"model" text NOT NULL,
	"rubric_version" text NOT NULL,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"state_hash" text NOT NULL,
	"answers" jsonb,
	"error_code" text,
	"error_message" text,
	"tokens_in" integer,
	"tokens_out" integer,
	"latency_ms" integer NOT NULL,
	"influenced_report" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "jev_decisions_identity" UNIQUE("run_id","task","subject_key","model","rubric_version"),
	CONSTRAINT "jev_decisions_mode" CHECK ("mode" in ('shadow', 'active')),
	CONSTRAINT "jev_decisions_status" CHECK ("status" in ('ok', 'error'))
);

CREATE TABLE "newsletter_sender_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"match_kind" text NOT NULL,
	"pattern" text NOT NULL,
	"source_name" text NOT NULL,
	CONSTRAINT "newsletter_sender_rules_match_unique" UNIQUE("match_kind","pattern")
);

CREATE TABLE "note_loads" (
	"note_id" uuid,
	"step" text,
	"run_date" date,
	CONSTRAINT "note_loads_pkey" PRIMARY KEY("note_id","step","run_date")
);

CREATE TABLE "note_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"note_id" uuid NOT NULL,
	"operation" text NOT NULL,
	"previous_content" text,
	"previous_scope" text,
	"previous_expires_at" date,
	"previous_steps" text[],
	"previous_applies_to" jsonb,
	"previous_active_from" date,
	"changed_by" text NOT NULL,
	"skill_execution_id" uuid,
	"conversation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "notes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"content" text NOT NULL,
	"scope" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now(),
	"expires_at" date,
	"created_by" text DEFAULT 'system',
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"source_question_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"source_key" text,
	"steps" text[] DEFAULT '{}'::text[] NOT NULL,
	"applies_to" jsonb,
	"active_from" date
);

CREATE TABLE "notification_reads" (
	"notification_key" text PRIMARY KEY,
	"read_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "pipeline_run_steps" (
	"id" uuid PRIMARY KEY,
	"run_id" uuid NOT NULL,
	"parent_id" uuid,
	"step" text NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"duration_ms" integer,
	"tokens_in" integer DEFAULT 0 NOT NULL,
	"tokens_out" integer DEFAULT 0 NOT NULL,
	"ai_calls" integer DEFAULT 0 NOT NULL,
	"search_calls" integer DEFAULT 0 NOT NULL,
	"flex_retries" integer DEFAULT 0 NOT NULL,
	"detail" jsonb
);

CREATE TABLE "pipeline_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"run_date" date NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"failed_step" text,
	"step_errors" jsonb,
	"started_at" timestamp with time zone DEFAULT now(),
	"completed_at" timestamp with time zone,
	"duration_ms" integer,
	"audio_cost_usd" double precision DEFAULT 0 NOT NULL
);

CREATE TABLE "prompt_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"version" integer NOT NULL,
	"section" text NOT NULL,
	"prompt_text" text NOT NULL,
	"active" boolean DEFAULT false,
	"change_summary" text,
	"approved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "push_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"endpoint" text NOT NULL UNIQUE,
	"p256dh" text NOT NULL,
	"auth" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "question_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"question_id" uuid NOT NULL,
	"event" text NOT NULL,
	"reason" text,
	"detail" jsonb,
	"created_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"kind" text NOT NULL,
	"question" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"status_detail" text,
	"merged_into" uuid,
	"answer" text,
	"sources" jsonb DEFAULT '[]' NOT NULL,
	"history" jsonb DEFAULT '[]' NOT NULL,
	"first_asked" date NOT NULL,
	"last_asked" date NOT NULL,
	"times_asked" integer DEFAULT 1 NOT NULL,
	"absorbed_at" timestamp with time zone,
	"answered_at" timestamp with time zone,
	"answer_status" text,
	"answer_outcome" text,
	"answer_conversation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "raw_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"run_date" date NOT NULL,
	"source_type" text NOT NULL,
	"source_name" text,
	"account_id" text,
	"message_id" text UNIQUE,
	"raw_content" text,
	"received_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "report_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"run_date" date NOT NULL,
	"kind" text NOT NULL,
	"skill_name" text NOT NULL,
	"parameters" jsonb NOT NULL,
	"preview" jsonb NOT NULL,
	"reason" text,
	"source_extraction_ids" uuid[] NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"status_detail" text,
	"skill_execution_id" uuid,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "report_audio" (
	"report_date" date,
	"chapter_key" text,
	"variant" text,
	"audio" bytea NOT NULL,
	"duration_ms" integer NOT NULL,
	"chars" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "report_audio_pkey" PRIMARY KEY("report_date","chapter_key","variant")
);

CREATE TABLE "rss_feeds" (
	"source_name" text PRIMARY KEY,
	"url" text NOT NULL,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"last_success_at" timestamp with time zone
);

CREATE TABLE "run_candidates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"run_id" uuid NOT NULL,
	"extraction_id" uuid NOT NULL,
	"raw_item_id" uuid,
	"source_type" text NOT NULL,
	"source_name" text,
	"ai_failed" boolean,
	"relevance_score" integer,
	"effective_relevance" real,
	"novelty" text,
	"gate_passed" boolean,
	"gate_reason" text,
	"gate_detail" jsonb,
	"synthesis_handoff" text,
	"synthesis_order" integer,
	"news_editor_order" integer,
	"included_in_report" boolean NOT NULL,
	"outcome" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "run_candidates_identity" UNIQUE("run_id","extraction_id")
);

CREATE TABLE "skill_executions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"run_date" date,
	"skill_name" text,
	"parameters" jsonb,
	"status" text,
	"result" text,
	"triggered_by" text,
	"created_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "source_daily_scores" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"source_name" text NOT NULL,
	"run_date" date NOT NULL,
	"items_received" integer DEFAULT 0,
	"items_included" integer DEFAULT 0,
	"avg_relevance" real,
	"avg_effective_relevance" real,
	"include_rate" real,
	"composite_score" real,
	"created_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "source_daily_scores_source_date" UNIQUE("source_name","run_date")
);

CREATE TABLE "source_quality" (
	"source_name" text PRIMARY KEY,
	"trust_score" real DEFAULT 1,
	"include_rate_30d" real,
	"avg_revealed_relevance" real,
	"quality_trend" text DEFAULT 'stable',
	"last_quality_shift" date,
	"promotional_rate_30d" real,
	"composite_score_30d" real,
	"is_active" boolean DEFAULT true,
	"disabled_at" date,
	"disabled_reason" text,
	"notes" text,
	"unsubscribe_url" text,
	"unsubscribe_checked_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now()
);

CREATE TABLE "user_settings" (
	"id" integer PRIMARY KEY DEFAULT 1,
	"ui_language" text DEFAULT 'en' NOT NULL,
	"content_language" text DEFAULT 'en' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "user_settings_singleton" CHECK ("id" = 1),
	CONSTRAINT "user_settings_ui_language_code" CHECK ("ui_language" ~ '^[a-z]{2}$'),
	CONSTRAINT "user_settings_content_language_code" CHECK ("content_language" ~ '^[a-z]{2}$')
);

ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_conversation_id_chat_conversations_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "chat_conversations"("id") ON DELETE CASCADE;
ALTER TABLE "context_builder_indexed_items" ADD CONSTRAINT "context_builder_indexed_items_W92qjJbRkJOb_fkey" FOREIGN KEY ("run_id") REFERENCES "context_builder_runs"("id");
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_raw_item_id_raw_items_id_fkey" FOREIGN KEY ("raw_item_id") REFERENCES "raw_items"("id");
ALTER TABLE "feedback_events" ADD CONSTRAINT "feedback_events_extraction_id_extractions_id_fkey" FOREIGN KEY ("extraction_id") REFERENCES "extractions"("id");
ALTER TABLE "jev_decisions" ADD CONSTRAINT "jev_decisions_run_id_pipeline_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "pipeline_runs"("id") ON DELETE CASCADE;
ALTER TABLE "note_loads" ADD CONSTRAINT "note_loads_note_id_notes_id_fkey" FOREIGN KEY ("note_id") REFERENCES "notes"("id") ON DELETE CASCADE;
ALTER TABLE "note_revisions" ADD CONSTRAINT "note_revisions_note_id_notes_id_fkey" FOREIGN KEY ("note_id") REFERENCES "notes"("id") ON DELETE CASCADE;
ALTER TABLE "note_revisions" ADD CONSTRAINT "note_revisions_skill_execution_id_skill_executions_id_fkey" FOREIGN KEY ("skill_execution_id") REFERENCES "skill_executions"("id") ON DELETE SET NULL;
ALTER TABLE "note_revisions" ADD CONSTRAINT "note_revisions_conversation_id_chat_conversations_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "chat_conversations"("id") ON DELETE SET NULL;
ALTER TABLE "pipeline_run_steps" ADD CONSTRAINT "pipeline_run_steps_run_id_pipeline_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "pipeline_runs"("id") ON DELETE CASCADE;
ALTER TABLE "question_events" ADD CONSTRAINT "question_events_question_id_questions_id_fkey" FOREIGN KEY ("question_id") REFERENCES "questions"("id") ON DELETE CASCADE;
ALTER TABLE "report_actions" ADD CONSTRAINT "report_actions_skill_execution_id_skill_executions_id_fkey" FOREIGN KEY ("skill_execution_id") REFERENCES "skill_executions"("id") ON DELETE SET NULL;
ALTER TABLE "run_candidates" ADD CONSTRAINT "run_candidates_run_id_pipeline_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "pipeline_runs"("id") ON DELETE CASCADE;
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
