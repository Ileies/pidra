-- The Context Builder's live progress snapshot moves from `.checkpoint.json` on the machine that ran it into the
-- run's own row, where it is scoped to its account. Its error records use the existing, so far unused `error_log`.
-- Additive: apply before deploying code that names the column.
ALTER TABLE public.context_builder_runs ADD COLUMN progress jsonb;
