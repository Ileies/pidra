-- Local-only through the guarded rehearsal runner. A generated chapter and its provider
-- attempts remain separate from the disposable report_audio cache and the old run estimate.
DO $guard$
BEGIN
  IF current_setting('pidra.migration_enforce', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'scoped audio jobs require an explicit migration gate';
  END IF;
END
$guard$;

CREATE TABLE public.audio_generation_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL CONSTRAINT audio_generation_jobs_user_id_users_id_fkey REFERENCES public.users (id),
  report_date date NOT NULL,
  chapter_key text NOT NULL,
  variant text NOT NULL,
  status text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  published_duration_ms integer,
  CONSTRAINT audio_generation_jobs_owner_id_uq UNIQUE (user_id, id),
  CONSTRAINT audio_generation_jobs_status_ck CHECK (status IN ('running', 'published', 'stale', 'failed', 'cache_hit')),
  CONSTRAINT audio_generation_jobs_dates_ck CHECK (isfinite(report_date) AND isfinite(started_at)
    AND (finished_at IS NULL OR (isfinite(finished_at) AND finished_at >= started_at))
    AND ((status = 'running') = (finished_at IS NULL))),
  CONSTRAINT audio_generation_jobs_duration_ck CHECK (
    (published_duration_ms IS NULL OR (published_duration_ms >= 0 AND status IN ('published', 'cache_hit')))
    AND (status <> 'published' OR published_duration_ms IS NOT NULL))
);
-- Failed jobs intentionally hold the same claim as running jobs. Only a confirmed terminal
-- state such as stale releases it; neither age nor the deletion of a cache row releases it.
CREATE UNIQUE INDEX audio_generation_jobs_claim_uq
  ON public.audio_generation_jobs (user_id, report_date, chapter_key, variant)
  WHERE status IN ('running', 'failed');
CREATE INDEX audio_generation_jobs_owner_started_idx ON public.audio_generation_jobs (user_id, started_at);

CREATE TABLE public.audio_provider_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL CONSTRAINT audio_provider_attempts_user_id_users_id_fkey REFERENCES public.users (id),
  job_id uuid NOT NULL,
  chars integer NOT NULL,
  status text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  duration_ms integer,
  estimated_cost_usd numeric(18, 12),
  CONSTRAINT audio_provider_attempts_job_owner_fk FOREIGN KEY (user_id, job_id)
    REFERENCES public.audio_generation_jobs (user_id, id),
  CONSTRAINT audio_provider_attempts_status_ck CHECK (status IN ('started', 'succeeded', 'failed')),
  CONSTRAINT audio_provider_attempts_dates_ck CHECK (isfinite(started_at)
    AND (finished_at IS NULL OR (isfinite(finished_at) AND finished_at >= started_at))
    AND ((status = 'started') = (finished_at IS NULL))),
  CONSTRAINT audio_provider_attempts_chars_ck CHECK (chars > 0),
  CONSTRAINT audio_provider_attempts_outcome_ck CHECK (
    (duration_ms IS NULL OR duration_ms >= 0)
    AND (estimated_cost_usd IS NULL OR (estimated_cost_usd >= 0 AND estimated_cost_usd < 'Infinity'::numeric))
    AND (status <> 'started' OR (duration_ms IS NULL AND estimated_cost_usd IS NULL))
    AND (status <> 'succeeded' OR (duration_ms IS NOT NULL AND estimated_cost_usd IS NOT NULL)))
);
CREATE INDEX audio_provider_attempts_owner_job_idx ON public.audio_provider_attempts (user_id, job_id);
CREATE INDEX audio_provider_attempts_owner_started_idx ON public.audio_provider_attempts (user_id, started_at);

ALTER TABLE public.audio_generation_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audio_generation_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_owner ON public.audio_generation_jobs
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);

ALTER TABLE public.audio_provider_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audio_provider_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_owner ON public.audio_provider_attempts
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);

-- Also defend against a deployment's ALTER DEFAULT PRIVILEGES policy; roles are not provisioned here.
REVOKE ALL PRIVILEGES ON TABLE public.audio_generation_jobs, public.audio_provider_attempts FROM PUBLIC;
