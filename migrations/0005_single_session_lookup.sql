-- Local rehearsal: a capability can resolve one exact SHA-256 digest, not read auth tables.
-- The two roles are provisioned separately. Never let the Web/CLI login own the function.
CREATE SCHEMA pidra_auth;
REVOKE ALL ON SCHEMA pidra_auth FROM PUBLIC;

CREATE FUNCTION pidra_auth.resolve_session(cookie_digest text)
RETURNS TABLE (user_id uuid, expires_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
STRICT
SET search_path = pg_catalog, pg_temp
SET row_security = on
SET app.user_id = ''
SET pidra.session_lookup_digest = ''
AS $resolver$
BEGIN
  IF octet_length(cookie_digest) <> 64 OR cookie_digest COLLATE "C" !~ '^[a-f0-9]{64}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('pidra.session_lookup_digest', cookie_digest, true);
  RETURN QUERY
    SELECT s.user_id, s.expires_at
    FROM public.auth_sessions AS s
    JOIN public.users AS u ON u.id = s.user_id
    WHERE s.id = cookie_digest
      AND s.expires_at > statement_timestamp()
      AND u.status = 'active'
      AND u.email_verified_at IS NOT NULL
      AND u.deleted_at IS NULL;
END;
$resolver$;

REVOKE ALL ON FUNCTION pidra_auth.resolve_session(text) FROM PUBLIC;

DO $permissions$
DECLARE
  definer_role text := current_setting('pidra.migration_session_definer', true);
  execute_role text := current_setting('pidra.migration_session_execute', true);
  role_id oid;
BEGIN
  IF current_setting('pidra.migration_enforce', true) IS DISTINCT FROM 'on'
     OR definer_role IS NULL OR execute_role IS NULL OR definer_role = execute_role THEN
    RAISE EXCEPTION 'exact session resolver requires distinct reviewed roles and explicit enforcement';
  END IF;
  FOR role_id IN
    SELECT oid FROM pg_catalog.pg_roles
     WHERE rolname IN (definer_role, execute_role)
  LOOP
    IF EXISTS (
      SELECT FROM pg_catalog.pg_roles
      WHERE oid = role_id AND (rolcanlogin OR rolsuper OR rolinherit OR rolbypassrls
        OR rolcreaterole OR rolcreatedb OR rolreplication)
    ) OR EXISTS (
      SELECT FROM pg_catalog.pg_auth_members AS m WHERE m.member = role_id OR m.roleid = role_id
    ) THEN
      RAISE EXCEPTION 'session resolver roles must be isolated non-login capabilities';
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_catalog.pg_roles WHERE rolname IN (definer_role, execute_role)) <> 2 THEN
    RAISE EXCEPTION 'session resolver roles must be provisioned first';
  END IF;
  IF EXISTS (
    SELECT FROM (VALUES (definer_role), (execute_role)) AS r(role_name)
    WHERE has_any_column_privilege(r.role_name, 'public.auth_sessions', 'SELECT')
       OR has_any_column_privilege(r.role_name, 'public.users', 'SELECT')
  ) THEN
    RAISE EXCEPTION 'no pre-existing read grants allowed on session resolution roles';
  END IF;

  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', definer_role);
  EXECUTE format('GRANT SELECT (id,user_id,expires_at) ON public.auth_sessions TO %I', definer_role);
  EXECUTE format('GRANT SELECT (id,status,email_verified_at,deleted_at) ON public.users TO %I', definer_role);
  EXECUTE format($policy$CREATE POLICY resolver_one_digest ON public.auth_sessions FOR SELECT TO %I
    USING (id = nullif(pg_catalog.current_setting('pidra.session_lookup_digest', true), ''))$policy$, definer_role);
  EXECUTE format($policy$CREATE POLICY resolver_one_account ON public.users FOR SELECT TO %I
    USING (id IN (
      SELECT auth_sessions.user_id FROM public.auth_sessions
      WHERE id = nullif(pg_catalog.current_setting('pidra.session_lookup_digest', true), '')
    ))$policy$, definer_role);

  EXECUTE format('GRANT USAGE, CREATE ON SCHEMA pidra_auth TO %I', definer_role);
  EXECUTE format('ALTER FUNCTION pidra_auth.resolve_session(text) OWNER TO %I', definer_role);
  EXECUTE format('REVOKE CREATE ON SCHEMA pidra_auth FROM %I', definer_role);
  EXECUTE format('GRANT USAGE ON SCHEMA pidra_auth TO %I', execute_role);
  EXECUTE format('GRANT EXECUTE ON FUNCTION pidra_auth.resolve_session(text) TO %I', execute_role);
END;
$permissions$;
