-- Private durable dispatch for an automatic briefing slot. This rehearsal does not activate a
-- scheduler, authorize a worker role, share inputs, or change the existing single-user deployment.
DO $guard$
BEGIN
  IF current_setting('pidra.migration_enforce', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'private briefing jobs require an explicit migration gate';
  END IF;
END
$guard$;

CREATE TABLE public.jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL CONSTRAINT jobs_user_id_users_id_fkey REFERENCES public.users (id),
  kind text NOT NULL DEFAULT 'private_briefing',
  run_date date NOT NULL,
  run_after timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  locked_at timestamptz,
  finished_at timestamptz,
  failure text,
  CONSTRAINT jobs_owner_slot_uq UNIQUE (user_id, kind, run_date),
  CONSTRAINT jobs_kind_ck CHECK (kind = 'private_briefing'),
  CONSTRAINT jobs_status_ck CHECK (status IN ('queued', 'running', 'completed', 'failed', 'blocked')),
  CONSTRAINT jobs_time_ck CHECK (
    isfinite(run_date) AND isfinite(run_after)
    AND (locked_at IS NULL OR (isfinite(locked_at) AND locked_at >= run_after))
    AND (finished_at IS NULL OR (isfinite(finished_at) AND locked_at IS NOT NULL AND finished_at >= locked_at))
    AND ((status = 'queued') = (locked_at IS NULL))
    AND ((status IN ('queued', 'running')) = (finished_at IS NULL))),
  CONSTRAINT jobs_failure_ck CHECK (CASE status
    WHEN 'failed' THEN failure IS NOT DISTINCT FROM 'briefing_failed'
    WHEN 'blocked' THEN failure IS NOT NULL AND failure IN ('already_running', 'no_longer_running')
    ELSE failure IS NULL
  END)
);
CREATE INDEX jobs_owner_queued_idx ON public.jobs (user_id, run_after, id) WHERE status = 'queued';

ALTER TABLE public.jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_owner ON public.jobs
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
REVOKE ALL PRIVILEGES ON TABLE public.jobs FROM PUBLIC;
