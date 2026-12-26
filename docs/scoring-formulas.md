# Scoring formulas

The gate, trust-score and topic-lifecycle math as implemented, checked against the code on 2026-10-30. **If this drifts from the code, trust the code**: these numbers change during tuning without anyone updating a doc.

## Relevance gate (`src/pipeline/gate.ts`)

The gate is one pure function with a named `GateReason` per outcome (see "Every item the pipeline discards says why" in `docs/architecture-rules.md`). Read `gate.ts` for the exact current rules per source type; it is the one place guaranteed not to disagree with `/[date]/triage`.

**Newsletter items:** `effective_relevance = relevance_score * trustMultiplier + corroboration_bonus`, passed at `>= 3.0`. `trustMultiplier` is `trust_score`, except that an item rated `>= 4` (`TRUST_PROOF_SCORE`) uses `max(1, trust_score)`: a distrusted source can never pull a strong item below its own score, while a trusted one still lifts it. Two checks run before the score:

- `skipped_by_extraction`: extraction found nothing worth extracting.
- `teaser_only`: the extracted `substance` is `"teaser"`, however it scored.

A failed extraction call is `extraction_failed` for every source type, decided before any of the above. Next comes `over_mail_limit`, also before any source type rule: a mail left unread because more than the day's full reads arrived (`src/pipeline/mail-reading.ts`). Neither `extraction_failed` nor `over_mail_limit` counts for source scoring.

**Corroboration bonus**, by the number of distinct raw items sharing an entity with the item (itself included): 2 sources +0.3, 3 sources +0.7, 4 or more +1.0, otherwise 0.

**`personal_email` / `sms`:** category-based, not score-based. `spam` and `general_news` are dropped; a mail to a `spam` mailbox passes only at `critical` or `high` urgency (otherwise `low_priority_mailbox`); `automated` passes only at `critical` or `high` urgency (otherwise `automated_low_urgency`); anything else passes on a positive score. Calendar and to-do items are `not_gated`. A mail Phase 2 read as a newsletter (`docs/newsletter-sources.md`) is gated as a newsletter item instead.

**`web_news` (the news desks):** the validation checks written by `src/news/validate/` run first, in this order: unverified source, outside the window, duplicate of another desk, already reported on an earlier day (word overlap, then the `news_dedup` judge call, which also marks same-event duplicates across desks). Then a significance threshold of 3 (`NEWS_THRESHOLD`), or 4 (`NEWS_ABROAD_THRESHOLD`) for a story about a country the reader follows from abroad.

## Source trust score (`src/pipeline/weekly-source-scoring.ts`)

`trust_score = clamp(0.5, 2.0, composite / 5)`, so a composite of 5/10 is neutral (1.0), 10/10 is 2.0 and 0/10 is 0.5. The composite is `max(30-day, 7-day)` when the last 7 days hold at least 5 items (`RECENT_MIN_ITEMS`), otherwise the 30-day figure: an improving source is noticed within a week, decay stays slow.

The daily composite per source (`src/pipeline/source-signal.ts`, written by `phase6/source-scoring.ts`) is `min(10, avg_neutral_relevance / 5 * 7 + include_rate * 3)`. It must not depend on trust, or low trust feeds itself through the gate: `neutral_relevance = relevance_score + corroboration_bonus` (no trust factor), and an item counts as included if it was in the report, or was `below_threshold` only because of trust (neutral relevance `>= 3`). `scripts/rescore-sources.ts` rebuilds `source_daily_scores` and every trust score from stored extractions with the current formulas (dry run by default, `--apply` writes); run it after changing them. `quality_trend` compares the item-weighted 7-day composite with the 30-day one: more than 0.5 above is `improving`, more than 0.5 below `declining`, otherwise `stable`.

This replaced an earlier conditional-bump design (`if include_rate > 0.6 and avg_relevance > 3.8, +0.10 ...`). Do not reintroduce it without checking why it changed.

## Topic lifecycle (`src/pipeline/topic-lifecycle.ts`)

- An active topic with no story update for 7 days becomes dormant (`TOPIC_DORMANT_DAYS`); a dormant one with none for 30 days becomes archived (`TOPIC_ARCHIVE_DAYS`). Archived topics and their summaries are retained.
- Dormant and archived topics matching a new newsletter claim are offered to Section 1 for a same-story decision. A confirmed continuation reactivates the existing row.
- `resolved` requires evidence of an ending in today's claim. Inactivity alone never resolves a topic.
- At most `TOPIC_ACTIVE_CAP` (15) topics are `active`. A candidate that would grow that count (a `new_topics` entry, or a dormant/archived topic revived to active) only gets in at capacity by out-valuing `weakestActiveTopic()`: ranked by `importance`, tie-broken by lower `update_count`, then older `last_updated`. A strict win (`isMoreValuable()`) bumps the incumbent to dormant; a tie or loss leaves the candidate at its current status. Candidates are ranked by model-supplied `importance` (`high|normal|low`, default `normal`) and processed strongest first. Resolving or refreshing an already-active topic never touches the count.

## Feedback signals

Implicit behavioral detection (calendar and to-do writes correlating with a report item) lives in `src/pipeline/implicit-feedback.ts`; explicit +/- ratings go through `rateExtraction()`. Read those files for the current weighting; the numbers move too often to restate here.

## Web search slots (`src/search/slots.ts`)

Two Brave-search slots feed Section 1 (the ids 1 and 3 are kept, the watched-entity slot 2 was removed with the entities feature):

1. **Topic deep-dive:** the most important active topic (by `importance`) not updated in the last 2 days, least recently updated first (`pickSlot1Topic`); if every active topic updated recently, the same ranking over all of them. Never "most updates": that looped (search, update, more updates, searched again).
3. **Self/project reputation:** one target per day, rotating by the run date's day of year (so a rerun of a past day searches what that day did) through `notes` with scope `search`.

Slots 4 (pre-meeting research) and 5 (user-specified search intent) are deliberately unbuilt (see "What's next" in `CLAUDE.md`).
