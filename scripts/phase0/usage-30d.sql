-- Phase 0: a single SELECT over one account's last 30 complete UTC report dates, excluding today. The account is
-- the transaction's app.user_id (usage.ts sets it); without one the query fails instead of reporting zeros.
-- Run only when authorised, in a read-only transaction. Output has fixed keys/buckets:
-- no raw labels (some contain email addresses), IDs, report bodies, prompts, errors or keys.
WITH bounds AS (
  SELECT (now() AT TIME ZONE 'UTC')::date AS until_day, current_setting('app.user_id')::uuid AS account
), runs AS (
  SELECT id, run_date, status, audio_cost_usd FROM pipeline_runs, bounds
  WHERE user_id = account AND run_date >= until_day - 30 AND run_date < until_day
), spans AS (
  SELECT s.run_id, s.status,
    CASE
      -- A future cost opportunity, NOT permission to share existing personalized output.
      WHEN s.step IN ('news:world','news:home','news:talk','news:serendipity') THEN 'potential_neutral_desks'
      WHEN s.step IN ('news:beat','news:field','phase3-websearch','phase4','phase4-review',
        'phase4-discover','phase4-questions','phase5-section1','phase5-section2',
        'phase5-actions','phase5-news','news:repeat-judge') THEN 'reader_work'
      -- This span mixes private mail and newsletters; old counters do not distinguish them.
      WHEN s.step = 'phase2' THEN 'mixed_extraction'
      ELSE 'other_unallocated'
    END AS bucket,
    s.tokens_in, s.tokens_out, s.ai_calls, s.search_calls, s.flex_retries
  FROM pipeline_run_steps s JOIN runs r ON r.id = s.run_id
), buckets AS (
  SELECT bucket, sum(tokens_in) AS input_tokens, sum(tokens_out) AS output_tokens,
         sum(ai_calls) AS ai_calls, sum(search_calls) AS search_requests, sum(flex_retries) AS flex_retries
  FROM spans GROUP BY bucket
), outside AS (
  -- Model work outside a briefing, by the UTC day it was done on (src/usage/model-usage.ts). Needs migration 0025.
  SELECT kind, sum(tokens_in) AS input_tokens, sum(tokens_out) AS output_tokens, sum(calls) AS ai_calls
  FROM model_usage, bounds WHERE user_id = account AND day >= until_day - 30 AND day < until_day GROUP BY kind
), builds AS (
  -- One harvest can cost more than a month of briefings. Builds before 2026-12-31 recorded no tokens.
  SELECT count(*) AS runs, count(*) FILTER (WHERE coalesce(sonnet_tokens_in, 0) = 0) AS runs_without_tokens,
    coalesce(sum(sonnet_tokens_in), 0) AS input_tokens, coalesce(sum(sonnet_tokens_out), 0) AS output_tokens
  FROM context_builder_runs, bounds
  WHERE user_id = account AND (started_at AT TIME ZONE 'UTC')::date >= until_day - 30 AND (started_at AT TIME ZONE 'UTC')::date < until_day
)
SELECT jsonb_build_object(
  'from_inclusive_utc', until_day - 30, 'until_exclusive_utc', until_day,
  'attempted_runs', (SELECT count(*) FROM runs),
  'completed_runs', (SELECT count(*) FROM runs WHERE status = 'completed'),
  'delivered_report_dates', (SELECT count(DISTINCT run_date) FROM runs WHERE status = 'completed'),
  'failed_runs', (SELECT count(*) FROM runs WHERE status = 'failed'),
  'other_status_runs', (SELECT count(*) FROM runs WHERE status NOT IN ('completed','failed')),
  'runs_without_trace', (SELECT count(*) FROM runs r WHERE NOT EXISTS (SELECT FROM spans s WHERE s.run_id = r.id)),
  'unfinished_spans', (SELECT count(*) FROM spans WHERE status = 'running'),
  'run_audio_estimate_usd', (SELECT coalesce(sum(audio_cost_usd),0) FROM runs),
  'traced_work', coalesce((SELECT jsonb_object_agg(bucket, to_jsonb(buckets) - 'bucket') FROM buckets), '{}'::jsonb),
  'outside_briefings', coalesce((SELECT jsonb_object_agg(kind, to_jsonb(outside) - 'kind') FROM outside), '{}'::jsonb),
  'context_builds', (SELECT to_jsonb(builds) FROM builds)
) AS usage FROM bounds;
