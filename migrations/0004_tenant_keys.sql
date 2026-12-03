-- Explicit local contract-stage rehearsal. Apply only after code uses the new conflict keys.
-- Deliberately keep credential_id and push endpoint globally unique. UUID identities remain stable.
-- Duplicate legacy data fails validation and rolls back; never delete or merge users' data to pass.
DO $guard$
BEGIN
  IF current_setting('pidra.migration_enforce', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'tenant key changes require an explicit migration gate';
  END IF;
  -- Some historical environments got a hand-applied global tombstone key. Keeping it would still
  -- reject another reader's matching source_key; dropping it blindly would conceal schema drift.
  IF EXISTS (
    SELECT FROM pg_catalog.pg_index i JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid
    WHERE i.indrelid = 'public.notes'::regclass AND i.indisunique AND i.indnkeyatts = 1
      AND a.attname = 'source_key' AND a.attnum = i.indkey[0]
  ) THEN RAISE EXCEPTION 'review legacy global notes.source_key index before tenant rekey'; END IF;
END
$guard$;
ALTER TABLE public.user_settings DROP CONSTRAINT user_settings_singleton;
ALTER TABLE public.auth_pin DROP CONSTRAINT auth_pin_pkey,
  ADD CONSTRAINT auth_pin_pkey PRIMARY KEY (user_id);
ALTER TABLE public.user_settings DROP CONSTRAINT user_settings_pkey,
  ADD CONSTRAINT user_settings_pkey PRIMARY KEY (user_id);
ALTER TABLE public.disabled_skills DROP CONSTRAINT disabled_skills_pkey,
  ADD CONSTRAINT disabled_skills_pkey PRIMARY KEY (user_id, skill_name);
ALTER TABLE public.enabled_skills DROP CONSTRAINT enabled_skills_pkey,
  ADD CONSTRAINT enabled_skills_pkey PRIMARY KEY (user_id, skill_name);
ALTER TABLE public.notification_reads DROP CONSTRAINT notification_reads_pkey,
  ADD CONSTRAINT notification_reads_pkey PRIMARY KEY (user_id, notification_key);
ALTER TABLE public.report_audio DROP CONSTRAINT report_audio_pkey,
  ADD CONSTRAINT report_audio_pkey PRIMARY KEY (user_id, report_date, chapter_key, variant);
ALTER TABLE public.rss_feeds DROP CONSTRAINT rss_feeds_pkey,
  ADD CONSTRAINT rss_feeds_pkey PRIMARY KEY (user_id, source_name);
ALTER TABLE public.source_quality DROP CONSTRAINT source_quality_pkey,
  ADD CONSTRAINT source_quality_pkey PRIMARY KEY (user_id, source_name);
ALTER TABLE public.daily_reports DROP CONSTRAINT daily_reports_report_date_key,
  ADD CONSTRAINT daily_reports_owner_key UNIQUE (user_id, report_date);
ALTER TABLE public.raw_items DROP CONSTRAINT raw_items_message_id_key,
  ADD CONSTRAINT raw_items_owner_key UNIQUE (user_id, message_id);
ALTER TABLE public.contacts DROP CONSTRAINT contacts_identifier_key,
  ADD CONSTRAINT contacts_owner_key UNIQUE (user_id, identifier);
ALTER TABLE public.source_daily_scores DROP CONSTRAINT source_daily_scores_source_date,
  ADD CONSTRAINT source_daily_scores_owner_key UNIQUE (user_id, source_name, run_date);
ALTER TABLE public.context_builder_indexed_items DROP CONSTRAINT cb_indexed_source_item,
  ADD CONSTRAINT context_builder_indexed_items_owner_key UNIQUE (user_id, source, item_id);
ALTER TABLE public.newsletter_sender_rules DROP CONSTRAINT newsletter_sender_rules_match_unique,
  ADD CONSTRAINT newsletter_sender_rules_owner_key UNIQUE (user_id, match_kind, pattern);
-- Do not guess which row was approved when legacy versions conflict.
ALTER TABLE public.prompt_versions ADD CONSTRAINT prompt_versions_owner_section_version_uq UNIQUE (user_id, section, version);
CREATE UNIQUE INDEX prompt_versions_one_active ON public.prompt_versions (user_id, section) WHERE active IS TRUE;
CREATE UNIQUE INDEX notes_owner_source_key_uq ON public.notes (user_id, source_key) WHERE source_key IS NOT NULL;
ALTER TABLE public.email_accounts ADD CONSTRAINT email_accounts_owner_key UNIQUE (user_id, host, account_user);
CREATE UNIQUE INDEX pipeline_runs_one_running ON public.pipeline_runs (user_id, run_date) WHERE status = 'running';

-- Preserve the delete actions of the *existing* foreign keys, now checking the parent belongs to
-- the same reader. PostgreSQL's targeted SET NULL clears the nullable reference, not the owner.
-- Arrays, snapshots and historical run_candidates.extraction_id are not live FK relationships.
ALTER TABLE public.chat_conversations ADD CONSTRAINT chat_conversations_owner_id_uq UNIQUE (user_id, id);
ALTER TABLE public.context_builder_runs ADD CONSTRAINT context_builder_runs_owner_id_uq UNIQUE (user_id, id);
ALTER TABLE public.extractions ADD CONSTRAINT extractions_owner_id_uq UNIQUE (user_id, id);
ALTER TABLE public.notes ADD CONSTRAINT notes_owner_id_uq UNIQUE (user_id, id);
ALTER TABLE public.pipeline_runs ADD CONSTRAINT pipeline_runs_owner_id_uq UNIQUE (user_id, id);
ALTER TABLE public.questions ADD CONSTRAINT questions_owner_id_uq UNIQUE (user_id, id);
ALTER TABLE public.raw_items ADD CONSTRAINT raw_items_owner_id_uq UNIQUE (user_id, id);
ALTER TABLE public.skill_executions ADD CONSTRAINT skill_executions_owner_id_uq UNIQUE (user_id, id);
ALTER TABLE public.chat_messages DROP CONSTRAINT "chat_messages_conversation_id_chat_conversations_id_fkey",
  ADD CONSTRAINT chat_messages_conversation_id_owner_fk FOREIGN KEY (user_id, conversation_id)
  REFERENCES public.chat_conversations (user_id, id) ON DELETE CASCADE;
ALTER TABLE public.context_builder_indexed_items DROP CONSTRAINT "context_builder_indexed_items_W92qjJbRkJOb_fkey",
  ADD CONSTRAINT context_builder_indexed_items_run_id_owner_fk FOREIGN KEY (user_id, run_id)
  REFERENCES public.context_builder_runs (user_id, id);
ALTER TABLE public.extractions DROP CONSTRAINT "extractions_raw_item_id_raw_items_id_fkey",
  ADD CONSTRAINT extractions_raw_item_id_owner_fk FOREIGN KEY (user_id, raw_item_id)
  REFERENCES public.raw_items (user_id, id);
ALTER TABLE public.feedback_events DROP CONSTRAINT "feedback_events_extraction_id_extractions_id_fkey",
  ADD CONSTRAINT feedback_events_extraction_id_owner_fk FOREIGN KEY (user_id, extraction_id)
  REFERENCES public.extractions (user_id, id);
ALTER TABLE public.jev_decisions DROP CONSTRAINT "jev_decisions_run_id_pipeline_runs_id_fkey",
  ADD CONSTRAINT jev_decisions_run_id_owner_fk FOREIGN KEY (user_id, run_id)
  REFERENCES public.pipeline_runs (user_id, id) ON DELETE CASCADE;
ALTER TABLE public.note_loads DROP CONSTRAINT "note_loads_note_id_notes_id_fkey",
  ADD CONSTRAINT note_loads_note_id_owner_fk FOREIGN KEY (user_id, note_id)
  REFERENCES public.notes (user_id, id) ON DELETE CASCADE;
ALTER TABLE public.note_revisions DROP CONSTRAINT "note_revisions_note_id_notes_id_fkey",
  ADD CONSTRAINT note_revisions_note_id_owner_fk FOREIGN KEY (user_id, note_id)
  REFERENCES public.notes (user_id, id) ON DELETE CASCADE;
ALTER TABLE public.note_revisions DROP CONSTRAINT "note_revisions_skill_execution_id_skill_executions_id_fkey",
  ADD CONSTRAINT note_revisions_skill_execution_id_owner_fk FOREIGN KEY (user_id, skill_execution_id)
  REFERENCES public.skill_executions (user_id, id) ON DELETE SET NULL (skill_execution_id);
ALTER TABLE public.note_revisions DROP CONSTRAINT "note_revisions_conversation_id_chat_conversations_id_fkey",
  ADD CONSTRAINT note_revisions_conversation_id_owner_fk FOREIGN KEY (user_id, conversation_id)
  REFERENCES public.chat_conversations (user_id, id) ON DELETE SET NULL (conversation_id);
ALTER TABLE public.pipeline_run_steps DROP CONSTRAINT "pipeline_run_steps_run_id_pipeline_runs_id_fkey",
  ADD CONSTRAINT pipeline_run_steps_run_id_owner_fk FOREIGN KEY (user_id, run_id)
  REFERENCES public.pipeline_runs (user_id, id) ON DELETE CASCADE;
ALTER TABLE public.question_events DROP CONSTRAINT "question_events_question_id_questions_id_fkey",
  ADD CONSTRAINT question_events_question_id_owner_fk FOREIGN KEY (user_id, question_id)
  REFERENCES public.questions (user_id, id) ON DELETE CASCADE;
ALTER TABLE public.report_actions DROP CONSTRAINT "report_actions_skill_execution_id_skill_executions_id_fkey",
  ADD CONSTRAINT report_actions_skill_execution_id_owner_fk FOREIGN KEY (user_id, skill_execution_id)
  REFERENCES public.skill_executions (user_id, id) ON DELETE SET NULL (skill_execution_id);
ALTER TABLE public.run_candidates DROP CONSTRAINT "run_candidates_run_id_pipeline_runs_id_fkey",
  ADD CONSTRAINT run_candidates_run_id_owner_fk FOREIGN KEY (user_id, run_id)
  REFERENCES public.pipeline_runs (user_id, id) ON DELETE CASCADE;
