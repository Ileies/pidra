-- Explicit local cutover rehearsal, never part of additive deployment. Legacy writers cannot run
-- after this point. Only the migration identity owns tables; runtime must not be a superuser/BYPASSRLS.
-- No privileges or public/shared rows are granted by this script.
DO $enforce$
DECLARE t text; scoped text := 'user_id = nullif(current_setting(''app.user_id'', true), '''')::uuid';
BEGIN
  IF current_setting('pidra.migration_enforce', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'tenant enforcement requires an explicit migration gate';
  END IF;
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
    -- Fail closed if policy drift is encountered; do not combine tenant scope with an old permissive rule.
    IF EXISTS (SELECT FROM pg_catalog.pg_policies p WHERE p.schemaname = 'public' AND p.tablename = t) THEN
      RAISE EXCEPTION 'review existing row policies on % before enforcement', t;
    END IF;
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN user_id SET NOT NULL', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_owner ON public.%I USING (%s) WITH CHECK (%s)', t, scoped, scoped);
  END LOOP;
  IF EXISTS (SELECT FROM pg_catalog.pg_policies WHERE schemaname = 'public' AND tablename = 'users') THEN
    RAISE EXCEPTION 'review existing account policies before enforcement';
  END IF;
END
$enforce$;

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.users FORCE ROW LEVEL SECURITY;
-- No tenant UPDATE/INSERT/DELETE policy: knowing one's UUID cannot make oneself an admin.
CREATE POLICY own_account_read ON public.users FOR SELECT
  USING (id = nullif(current_setting('app.user_id', true), '')::uuid);
