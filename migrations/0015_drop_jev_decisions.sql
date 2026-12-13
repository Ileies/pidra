-- Retire the Jev decision ledger. The table's policy, constraints and indexes go with it; 0001 to 0004
-- stay untouched as history. The two Jev rubric prompts are deleted too (FORCE row security would hide
-- every row from the owner, so it is lifted for the one statement and restored in the same transaction).
DROP TABLE IF EXISTS public.jev_decisions;

ALTER TABLE public.prompt_versions NO FORCE ROW LEVEL SECURITY;
DELETE FROM public.prompt_versions WHERE section IN ('jev_news_impact', 'jev_news_novelty');
ALTER TABLE public.prompt_versions FORCE ROW LEVEL SECURITY;
