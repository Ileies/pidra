-- Retire the newsletter flag `kind` replaced in 0017. Apply only after the deploy that reads `kind`: older code selects this column.
ALTER TABLE public.email_accounts DROP COLUMN is_news_account;
