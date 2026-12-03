-- Local rehearsal for closed-beta invitations and recovery credentials. No backfill or role grants.
DO $guard$
BEGIN
  IF current_setting('pidra.migration_enforce', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'beta access grants require an explicit migration gate';
  END IF;
END
$guard$;
CREATE TABLE public.beta_access_grants (
  user_id uuid NOT NULL CONSTRAINT beta_access_grants_user_id_users_id_fkey REFERENCES public.users(id),
  digest text NOT NULL,
  kind text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  CONSTRAINT beta_access_grants_pkey PRIMARY KEY (user_id,digest),
  CONSTRAINT beta_access_grants_kind_check CHECK (kind IN ('invite','recovery')),
  CONSTRAINT beta_access_grants_digest_check CHECK (digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT beta_access_grants_expiry_check CHECK (isfinite(created_at) AND isfinite(expires_at) AND expires_at > created_at),
  CONSTRAINT beta_access_grants_used_check CHECK (used_at IS NULL OR (isfinite(used_at) AND used_at >= created_at AND used_at < expires_at))
);
ALTER TABLE public.beta_access_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.beta_access_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_owner ON public.beta_access_grants
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
REVOKE ALL PRIVILEGES ON TABLE public.beta_access_grants FROM PUBLIC;
