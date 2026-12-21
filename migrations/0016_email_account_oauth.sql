-- Per-account OAuth2 sign-in for mailboxes (Google, Microsoft). A mailbox now signs in either with a
-- password or with the refresh token its provider issued, never both: the password becomes optional,
-- the token is AES-256-GCM ciphertext like the password (`src/config/crypto.ts`), and `oauth_error`
-- holds the provider's error code once the grant stopped working (revoked, expired), so the dashboard
-- can ask for a reconnect. Every existing row stays a password account.
ALTER TABLE public.email_accounts
  ADD COLUMN auth_kind text NOT NULL DEFAULT 'password',
  ADD COLUMN oauth_refresh_token text,
  ADD COLUMN oauth_error text,
  ADD COLUMN oauth_error_at timestamptz;

ALTER TABLE public.email_accounts ALTER COLUMN password DROP NOT NULL;

ALTER TABLE public.email_accounts
  ADD CONSTRAINT email_accounts_auth_kind_ck CHECK (auth_kind IN ('password', 'google', 'microsoft')),
  ADD CONSTRAINT email_accounts_credential_ck CHECK (
    (auth_kind = 'password' AND password IS NOT NULL AND oauth_refresh_token IS NULL)
    OR (auth_kind <> 'password' AND password IS NULL AND oauth_refresh_token IS NOT NULL)
  ),
  ADD CONSTRAINT email_accounts_oauth_error_ck CHECK (
    (oauth_error IS NULL AND oauth_error_at IS NULL)
    OR (auth_kind <> 'password' AND oauth_error ~ '^[a-z_]{1,64}$' AND oauth_error_at IS NOT NULL)
  );
