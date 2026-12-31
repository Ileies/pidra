-- Model tokens spent outside a briefing run (the assistant, a deep dive, the weekly prompt review), one row per account,
-- UTC day and kind of work. A run's tokens are on `pipeline_run_steps` and a harvest's on `context_builder_runs`, so the
-- three together are everything an account's text calls cost. Counts only: no price, no content.
-- Additive: apply before deploying code that writes it (`src/usage/model-usage.ts`).
CREATE TABLE public.model_usage (
  user_id uuid NOT NULL CONSTRAINT model_usage_user_id_users_id_fkey REFERENCES public.users (id),
  day date NOT NULL,
  kind text NOT NULL,
  calls integer NOT NULL,
  tokens_in bigint NOT NULL,
  tokens_out bigint NOT NULL,
  CONSTRAINT model_usage_pkey PRIMARY KEY (user_id, day, kind),
  CONSTRAINT model_usage_kind_ck CHECK (kind IN ('assistant', 'deepen', 'meta_run')),
  CONSTRAINT model_usage_counts_ck CHECK (calls > 0 AND tokens_in >= 0 AND tokens_out >= 0)
);

ALTER TABLE public.model_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.model_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_owner ON public.model_usage
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);

REVOKE ALL PRIVILEGES ON TABLE public.model_usage FROM PUBLIC;
