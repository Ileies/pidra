-- Per-account login and operator account management, as execute-only functions next to 0005's
-- resolver: a passkey id resolves to its account, an operator can find, list and create accounts.
-- Same two no-login roles as 0005 (GUCs pidra.migration_session_definer / _execute). The definer owns
-- every function and holds only the column grants and one-row policies below; the Web login holds
-- only EXECUTE. Cross-account reads exist only inside these functions, never as table access.
DO $permissions$
DECLARE
  definer_role text := current_setting('pidra.migration_session_definer', true);
  execute_role text := current_setting('pidra.migration_session_execute', true);
BEGIN
  IF current_setting('pidra.migration_enforce', true) IS DISTINCT FROM 'on'
     OR definer_role IS NULL OR execute_role IS NULL OR definer_role = execute_role THEN
    RAISE EXCEPTION 'account lookup requires distinct reviewed roles and explicit enforcement';
  END IF;
  IF to_regprocedure('pidra_auth.resolve_session(text)') IS NULL
     OR (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = to_regprocedure('pidra_auth.resolve_session(text)'))
        IS DISTINCT FROM to_regrole(definer_role)::oid THEN
    RAISE EXCEPTION 'migration 0005 must be applied with the same definer role first';
  END IF;
  IF to_regrole(execute_role) IS NULL THEN
    RAISE EXCEPTION 'session resolver roles must be provisioned first';
  END IF;

  EXECUTE format('GRANT SELECT (user_id, credential_id, rp_id) ON public.auth_credentials TO %I', definer_role);
  EXECUTE format('GRANT SELECT (email, role, created_at) ON public.users TO %I', definer_role);
  EXECUTE format('GRANT INSERT (email, email_verified_at, role, status) ON public.users TO %I', definer_role);
  EXECUTE format('GRANT SELECT (user_id, kind, expires_at, used_at) ON public.beta_access_grants TO %I', definer_role);

  EXECUTE format($policy$CREATE POLICY resolver_one_credential ON public.auth_credentials FOR SELECT TO %I
    USING (credential_id = nullif(pg_catalog.current_setting('pidra.credential_lookup_id', true), ''))$policy$, definer_role);
  EXECUTE format($policy$CREATE POLICY directory_credentials ON public.auth_credentials FOR SELECT TO %I
    USING (pg_catalog.current_setting('pidra.directory_lookup', true) = 'on')$policy$, definer_role);
  EXECUTE format($policy$CREATE POLICY resolver_credential_account ON public.users FOR SELECT TO %I
    USING (id IN (
      SELECT auth_credentials.user_id FROM public.auth_credentials
      WHERE credential_id = nullif(pg_catalog.current_setting('pidra.credential_lookup_id', true), '')
    ))$policy$, definer_role);
  EXECUTE format($policy$CREATE POLICY directory_accounts ON public.users FOR SELECT TO %I
    USING (pg_catalog.current_setting('pidra.directory_lookup', true) = 'on')$policy$, definer_role);
  EXECUTE format($policy$CREATE POLICY directory_create_account ON public.users FOR INSERT TO %I
    WITH CHECK (role = 'user' AND status = 'active' AND deleted_at IS NULL
      AND pg_catalog.current_setting('pidra.account_create', true) = 'on')$policy$, definer_role);
  EXECUTE format($policy$CREATE POLICY directory_grants ON public.beta_access_grants FOR SELECT TO %I
    USING (pg_catalog.current_setting('pidra.directory_lookup', true) = 'on')$policy$, definer_role);
END;
$permissions$;

-- The account behind one passkey id for one relying party; active, verified accounts only.
CREATE FUNCTION pidra_auth.resolve_credential(p_credential_id text, p_rp_id text)
RETURNS TABLE (user_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
STRICT
SET search_path = pg_catalog, pg_temp
SET row_security = on
SET app.user_id = ''
SET pidra.credential_lookup_id = ''
AS $resolver$
BEGIN
  IF length(p_credential_id) NOT BETWEEN 1 AND 1364 OR p_credential_id COLLATE "C" !~ '^[A-Za-z0-9_-]+$'
     OR length(p_rp_id) NOT BETWEEN 1 AND 253 THEN
    RETURN;
  END IF;
  PERFORM set_config('pidra.credential_lookup_id', p_credential_id, true);
  RETURN QUERY
    SELECT c.user_id
    FROM public.auth_credentials AS c
    JOIN public.users AS u ON u.id = c.user_id
    WHERE c.credential_id = p_credential_id
      AND c.rp_id = p_rp_id
      AND u.status = 'active'
      AND u.email_verified_at IS NOT NULL
      AND u.deleted_at IS NULL;
END;
$resolver$;

-- One account by e-mail (case-insensitive), whatever its state, so an operator can act on it.
CREATE FUNCTION pidra_auth.find_account(p_email text)
RETURNS TABLE (user_id uuid, role text, status text)
LANGUAGE plpgsql
SECURITY DEFINER
STRICT
SET search_path = pg_catalog, pg_temp
SET row_security = on
SET app.user_id = ''
SET pidra.directory_lookup = ''
AS $directory$
BEGIN
  IF length(p_email) NOT BETWEEN 3 AND 254 THEN
    RETURN;
  END IF;
  PERFORM set_config('pidra.directory_lookup', 'on', true);
  RETURN QUERY
    SELECT u.id, u.role, u.status
    FROM public.users AS u
    WHERE lower(u.email) = lower(p_email) AND u.deleted_at IS NULL;
END;
$directory$;

-- Every live account with just enough state for an operator page; never a credential or a digest.
CREATE FUNCTION pidra_auth.list_accounts()
RETURNS TABLE (user_id uuid, email text, role text, status text, created_at timestamptz,
               has_passkey boolean, invite_pending boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = on
SET app.user_id = ''
SET pidra.directory_lookup = ''
AS $directory$
BEGIN
  PERFORM set_config('pidra.directory_lookup', 'on', true);
  RETURN QUERY
    SELECT u.id, u.email, u.role, u.status, u.created_at,
           EXISTS (SELECT 1 FROM public.auth_credentials AS c WHERE c.user_id = u.id),
           EXISTS (SELECT 1 FROM public.beta_access_grants AS g
                   WHERE g.user_id = u.id AND g.kind = 'invite' AND g.used_at IS NULL
                     AND g.expires_at > statement_timestamp())
    FROM public.users AS u
    WHERE u.deleted_at IS NULL
    ORDER BY u.created_at, u.id;
END;
$directory$;

-- A new, active reader. The operator vouches for the address (the invite link is the proof of
-- receipt), so it is stored as verified; the role is always 'user', never an admin.
CREATE FUNCTION pidra_auth.create_account(p_email text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
STRICT
SET search_path = pg_catalog, pg_temp
SET row_security = on
SET app.user_id = ''
SET pidra.directory_lookup = ''
SET pidra.account_create = ''
AS $create$
DECLARE
  new_id uuid;
BEGIN
  IF length(p_email) NOT BETWEEN 3 AND 254 OR p_email COLLATE "C" !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' THEN
    RAISE EXCEPTION 'invalid e-mail address' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('pidra.directory_lookup', 'on', true);
  PERFORM set_config('pidra.account_create', 'on', true);
  INSERT INTO public.users (email, email_verified_at, role, status)
  VALUES (p_email, statement_timestamp(), 'user', 'active')
  RETURNING id INTO new_id;
  RETURN new_id;
END;
$create$;

DO $ownership$
DECLARE
  definer_role text := current_setting('pidra.migration_session_definer', true);
  execute_role text := current_setting('pidra.migration_session_execute', true);
  fn text;
BEGIN
  EXECUTE format('GRANT CREATE ON SCHEMA pidra_auth TO %I', definer_role);
  FOREACH fn IN ARRAY ARRAY[
    'pidra_auth.resolve_credential(text,text)', 'pidra_auth.find_account(text)',
    'pidra_auth.list_accounts()', 'pidra_auth.create_account(text)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', fn);
    EXECUTE format('ALTER FUNCTION %s OWNER TO %I', fn, definer_role);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', fn, execute_role);
  END LOOP;
  EXECUTE format('REVOKE CREATE ON SCHEMA pidra_auth FROM %I', definer_role);
END;
$ownership$;
