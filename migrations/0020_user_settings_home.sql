-- Each account's own news home: where the home and talk desks look, and which other countries' headlines matter to
-- it. All null means "not set": the owner then falls back to NEWS_HOME_* and any other account runs without the
-- home desk (`newsEnvFor` in src/news/config.ts). Nothing is backfilled.
ALTER TABLE public.user_settings
  ADD COLUMN home_country text,
  ADD COLUMN home_city text,
  ADD COLUMN home_region text,
  ADD COLUMN also_countries jsonb,
  ADD CONSTRAINT user_settings_home_country_code CHECK (home_country ~ '^[A-Z]{2}$'),
  ADD CONSTRAINT user_settings_home_needs_country CHECK (home_country IS NOT NULL OR (home_city IS NULL AND home_region IS NULL AND also_countries IS NULL)),
  ADD CONSTRAINT user_settings_also_countries_array CHECK (jsonb_typeof(also_countries) = 'array');
