-- What an account may use: its package (`src/usage/packages.ts` holds what each one includes) and how many assistant
-- messages it sent today, counted here so deleting a conversation cannot reset it. Existing accounts start on
-- 'news'; the owner account is never limited, whatever its row says.
ALTER TABLE public.user_settings
  ADD COLUMN package text NOT NULL DEFAULT 'news',
  ADD COLUMN agent_messages_day date,
  ADD COLUMN agent_messages integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT user_settings_package_known CHECK (package IN ('mail', 'news', 'pro')),
  ADD CONSTRAINT user_settings_agent_messages_range CHECK (agent_messages >= 0);
