-- Switch a mailbox off without deleting it: while `disabled_at` is set, neither the briefing run nor the Context
-- Builder reads it, and everything else about the row (credential, settings) stays. Every existing mailbox stays on.
ALTER TABLE public.email_accounts ADD COLUMN disabled_at timestamptz;
