-- Local rehearsal: migrate historical rows to one verified owner, never to a platform or demo account.
-- The runner passes the identity explicitly inside the transaction. No arbitrary first user, domain,
-- inferred login, or default. Running this against a multi-account database is never supported.
DO $backfill$
DECLARE
  owner_id uuid := nullif(current_setting('pidra.migration_owner_id', true), '')::uuid;
  owner_email text := nullif(current_setting('pidra.migration_owner_email', true), '');
  t text; incompatible boolean;
BEGIN
  LOCK TABLE public.users IN SHARE MODE;
  IF owner_id IS NULL OR owner_email IS NULL OR (SELECT count(*) FROM public.users) <> 1
     OR NOT EXISTS (SELECT FROM public.users u
                    WHERE u.id = owner_id AND u.email = owner_email AND u.email_verified_at IS NOT NULL
                      AND u.role = 'admin' AND u.status = 'active' AND u.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'owner backfill requires one explicitly identified, verified active admin';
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
    EXECUTE format('LOCK TABLE public.%I IN SHARE ROW EXCLUSIVE MODE', t);
    EXECUTE format('SELECT EXISTS (SELECT FROM public.%I WHERE user_id <> $1)', t)
      INTO incompatible USING owner_id;
    IF incompatible THEN RAISE EXCEPTION 'owner mismatch in historical table %', t; END IF;
    EXECUTE format('UPDATE public.%I SET user_id = $1 WHERE user_id IS NULL', t) USING owner_id;
  END LOOP;
END
$backfill$;
