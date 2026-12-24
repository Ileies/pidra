-- What a mailbox is used for (`src/config/mailbox-kinds.ts`) replaces the yes/no newsletter flag. The one
-- meaning the flag had becomes kind `news`; every other mailbox starts as `personal`. `is_news_account`
-- stays until 0018, so the code deployed before this one keeps working in between. FORCE row security
-- would hide every row from the owner, so it is lifted for the one statement and restored in the same transaction.
ALTER TABLE public.email_accounts
  ADD COLUMN kind text NOT NULL DEFAULT 'personal',
  ADD CONSTRAINT email_accounts_kind_ck CHECK (kind IN ('personal', 'work', 'news', 'spam'));

ALTER TABLE public.email_accounts NO FORCE ROW LEVEL SECURITY;
UPDATE public.email_accounts SET kind = 'news' WHERE is_news_account;
ALTER TABLE public.email_accounts FORCE ROW LEVEL SECURITY;
