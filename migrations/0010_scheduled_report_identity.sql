-- Local-only exact run identity for conservative recovery of an already committed briefing.
-- Existing reports and jobs stay unassigned; this migration does not enable or retry any jobs.
DO $guard$
BEGIN
  IF current_setting('pidra.migration_enforce', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'scheduled report identity requires an explicit migration gate';
  END IF;
END
$guard$;

-- The globally unique run ID is not sufficient to prove its owner AND day.
ALTER TABLE public.pipeline_runs ADD CONSTRAINT pipeline_runs_owner_date_id_uq
  UNIQUE (user_id, run_date, id);

ALTER TABLE public.jobs
  ADD COLUMN run_id uuid,
  ADD CONSTRAINT jobs_queued_run_ck CHECK (status <> 'queued' OR run_id IS NULL),
  ADD CONSTRAINT jobs_run_owner_date_fk FOREIGN KEY (user_id, run_date, run_id)
    REFERENCES public.pipeline_runs (user_id, run_date, id);
CREATE UNIQUE INDEX jobs_run_link_uq ON public.jobs (run_id) WHERE run_id IS NOT NULL;

ALTER TABLE public.daily_reports
  ADD COLUMN scheduled_run_id uuid,
  ADD CONSTRAINT daily_reports_scheduled_run_owner_date_fk FOREIGN KEY (user_id, report_date, scheduled_run_id)
    REFERENCES public.pipeline_runs (user_id, run_date, id);

CREATE FUNCTION public.clear_scheduled_report_identity() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog
AS $clear$
BEGIN
  NEW.scheduled_run_id := NULL;
  RETURN NEW;
END
$clear$;
REVOKE ALL PRIVILEGES ON FUNCTION public.clear_scheduled_report_identity() FROM PUBLIC;

-- UPDATE OF detects even byte-identical report rewrites. Recovery must not attribute a manual or
-- later publication to an old scheduled job. Deliberately exclude the marker itself and generated
-- search_tsv: the scoped publisher can mark the newly written report in the same transaction.
CREATE TRIGGER daily_reports_clear_scheduled_run
  BEFORE UPDATE OF id, user_id, report_date, full_report, report_json, short_summary, item_count,
    items_included, items_filtered, tokens_in, tokens_out, ai_calls, web_searches_run,
    question_gate_fired, created_at ON public.daily_reports
  FOR EACH ROW EXECUTE FUNCTION public.clear_scheduled_report_identity();
