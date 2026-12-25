-- Each account searches with its own Brave API key (AES-256-GCM ciphertext, `src/config/crypto.ts`) and has its own
-- daily count, kept next to the key so one statement can reserve a call and hand the key out
-- (`src/search/account-key.ts`). Without a key an account has no news. `brave_daily_usage`, the pool every account
-- shared, is no longer written; drop it once no deployed code names it.
ALTER TABLE public.user_settings
  ADD COLUMN brave_api_key text,
  ADD COLUMN brave_calls_day date,
  ADD COLUMN brave_calls integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT user_settings_brave_calls_range CHECK (brave_calls BETWEEN 0 AND 30);
