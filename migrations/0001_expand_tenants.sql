-- Expand only: compatible with the legacy application; NULL means unassigned, never shared.
-- No service/owner credentials or synthetic identity belong in the permanent schema.
CREATE TABLE public.users (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  email text NOT NULL,
  email_verified_at timestamptz,
  role text NOT NULL DEFAULT 'user' CONSTRAINT users_role_check CHECK (role IN ('user','admin')),
  status text NOT NULL DEFAULT 'active' CONSTRAINT users_status_check CHECK (status IN ('active','suspended','deleting','demo')),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  last_login_at timestamptz
);
CREATE UNIQUE INDEX users_email_lower_uq ON public.users (lower(email));

-- Legacy source URLs/rules, private prompts' inputs, report data and even news mailboxes are not public.
-- Historical prompt versions are private too; only brave_daily_usage stays a platform aggregate.
DO $expand$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'active_topics', 'auth_credentials', 'auth_pin', 'auth_sessions',
    'chat_conversations', 'chat_messages', 'contacts', 'context_builder_indexed_items',
    'context_builder_runs', 'context_corrections', 'daily_reports', 'disabled_skills',
    'email_accounts', 'enabled_skills', 'extractions', 'feedback_events',
    'ingest_drops', 'jev_decisions', 'newsletter_sender_rules', 'note_loads',
    'note_revisions', 'notes', 'notification_reads', 'pipeline_run_steps',
    'pipeline_runs', 'prompt_versions', 'push_subscriptions', 'question_events', 'questions',
    'raw_items', 'report_actions', 'report_audio', 'rss_feeds',
    'run_candidates', 'skill_executions', 'source_daily_scores', 'source_quality',
    'user_settings'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN user_id uuid CONSTRAINT %I REFERENCES public.users(id)',
      t, t || '_user_id_users_id_fkey');
    EXECUTE format('CREATE INDEX %I ON public.%I (user_id)', t || '_user_id_idx', t);
  END LOOP;
END
$expand$;
