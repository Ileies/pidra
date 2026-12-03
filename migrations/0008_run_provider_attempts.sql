-- Local-only run accounting. Runtime/role changes and any replacement of platform quota
-- enforcement are separate: this migration grants no access to the global Brave counter.
DO $guard$
BEGIN
  IF current_setting('pidra.migration_enforce', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'scoped run accounting requires an explicit migration gate';
  END IF;
END
$guard$;

CREATE TABLE public.run_provider_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL CONSTRAINT run_provider_attempts_user_id_users_id_fkey REFERENCES public.users (id),
  run_id uuid NOT NULL,
  provider text NOT NULL,
  operation text NOT NULL,
  model text,
  requested_tier text,
  reported_tier text,
  status text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  quota_day date,
  http_status integer,
  tokens_in integer,
  tokens_out integer,
  cached_input_tokens integer,
  CONSTRAINT run_provider_attempts_run_owner_fk FOREIGN KEY (user_id, run_id)
    REFERENCES public.pipeline_runs (user_id, id),
  CONSTRAINT run_provider_attempts_provider_operation_ck CHECK (
    (provider = 'openai' AND operation IN ('extraction', 'synthesis', 'conversation') AND quota_day IS NULL)
    OR (provider = 'brave' AND operation IN ('web', 'news', 'context')
      AND quota_day IS NOT NULL AND isfinite(quota_day)
      AND model IS NULL AND requested_tier IS NULL AND reported_tier IS NULL
      AND tokens_in IS NULL AND tokens_out IS NULL AND cached_input_tokens IS NULL)),
  CONSTRAINT run_provider_attempts_status_ck CHECK (status IN ('started', 'succeeded', 'failed')),
  CONSTRAINT run_provider_attempts_time_ck CHECK (
    isfinite(started_at) AND (finished_at IS NULL OR (isfinite(finished_at) AND finished_at >= started_at))
    AND ((status = 'started') = (finished_at IS NULL))),
  CONSTRAINT run_provider_attempts_metadata_ck CHECK (
    (model IS NULL OR model ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')
    AND (requested_tier IS NULL OR requested_tier ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$')
    AND (reported_tier IS NULL OR reported_tier ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$')),
  CONSTRAINT run_provider_attempts_outcomes_ck CHECK (
    (http_status IS NULL OR http_status BETWEEN 100 AND 599)
    AND (tokens_in IS NULL OR tokens_in >= 0)
    AND (tokens_out IS NULL OR tokens_out >= 0)
    AND (cached_input_tokens IS NULL OR
      (cached_input_tokens >= 0 AND (tokens_in IS NULL OR cached_input_tokens <= tokens_in)))
    AND (status <> 'started' OR
      (http_status IS NULL AND reported_tier IS NULL AND tokens_in IS NULL AND tokens_out IS NULL AND cached_input_tokens IS NULL)))
);
CREATE INDEX run_provider_attempts_owner_run_idx ON public.run_provider_attempts (user_id, run_id);
CREATE INDEX run_provider_attempts_owner_started_idx ON public.run_provider_attempts (user_id, started_at);

ALTER TABLE public.run_provider_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.run_provider_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_owner ON public.run_provider_attempts
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);

-- Defend against default grants as well. Only separately provisioned roles can touch this table.
REVOKE ALL PRIVILEGES ON TABLE public.run_provider_attempts FROM PUBLIC;
