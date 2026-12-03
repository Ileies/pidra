-- Private checkpoint for each mailbox that actually completed a snapshot. Historical successful
-- briefings do not prove any mailbox succeeded, so introduce this table empty.
DO $guard$
BEGIN
  IF current_setting('pidra.migration_enforce', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'IMAP mailbox checkpoints require an explicit migration gate';
  END IF;
END
$guard$;

ALTER TABLE public.email_accounts ADD CONSTRAINT email_accounts_owner_id_uq UNIQUE (user_id, id);

CREATE TABLE public.imap_mailbox_checkpoints (
  user_id uuid NOT NULL CONSTRAINT imap_mailbox_checkpoints_user_id_users_id_fkey REFERENCES public.users (id),
  mailbox_id uuid NOT NULL,
  last_succeeded_at timestamptz NOT NULL,
  CONSTRAINT imap_mailbox_checkpoints_pkey PRIMARY KEY (user_id, mailbox_id),
  CONSTRAINT imap_mailbox_checkpoints_owner_mailbox_fk FOREIGN KEY (user_id, mailbox_id)
    REFERENCES public.email_accounts (user_id, id) ON DELETE CASCADE,
  CONSTRAINT imap_mailbox_checkpoints_finite_ck CHECK (isfinite(last_succeeded_at))
);

ALTER TABLE public.imap_mailbox_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imap_mailbox_checkpoints FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_owner ON public.imap_mailbox_checkpoints
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
REVOKE ALL PRIVILEGES ON TABLE public.imap_mailbox_checkpoints FROM PUBLIC;
