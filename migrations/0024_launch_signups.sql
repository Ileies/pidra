-- Addresses left on the public homepage for the one email that says PIDRA is open. They belong to no account, so the
-- table has no user_id and no row policy: it is platform data like `brave_daily_usage`. Nothing but the address and
-- the moment it was given is kept, and the operator empties the table once that email is sent (`/admin`).
CREATE TABLE public.launch_signups (
  email text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT launch_signups_email_check CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254)
);
REVOKE ALL ON public.launch_signups FROM PUBLIC;
