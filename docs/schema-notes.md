# Schema notes

`src/db/schema/` is the single source of truth for columns; nothing here duplicates it. This file records what each table is for and the cross-cutting rules that are not obvious from the column list.

The schema is split by concern and re-exported from `src/db/schema/index.ts`, so every `../db/schema` import and `drizzle.config.ts` (`schema: "./src/db/schema"`) resolve to the directory. `columns.ts` holds the shared `pk()` / `createdAt()` / `updatedAt()` helpers; schema comments are one line per table, so the rationale lives here.

- `pipeline.ts`: `raw_items`, `extractions`, `ingest_drops`, `active_topics`, `daily_reports`, `report_audio`, `brave_daily_usage`, `report_actions`, `feedback_events`, `push_subscriptions`, `pipeline_runs`, `pipeline_run_steps`, `run_candidates`, `notification_reads`
- `context.ts`: `source_quality`, `source_daily_scores`, `contacts`, `context_builder_runs`, `context_builder_indexed_items`, `context_corrections`
- `notes.ts`: `notes`, `note_revisions`, `note_loads`
- `questions.ts`: `questions`, `question_events`
- `chat.ts`: `chat_conversations`, `chat_messages`
- `auth.ts`: `auth_credentials`, `auth_pin`, `auth_sessions`
- `config.ts`: `prompt_versions`, `disabled_skills`, `enabled_skills`, `skill_executions`, `user_settings`, `email_accounts`, `newsletter_sender_rules`, `rss_feeds`

Also `tenancy.ts` (`users`), `jobs.ts` and `usage.ts` (account-private briefing jobs, run provider attempts and usage metering) and `audio.ts`, added with the multi-user groundwork (see "Tenancy" below).

Each table has one writer module; don't add a second writer (`email_accounts` has the one deliberate, narrow exception under "Email accounts"). Tables described below as append-only (`question_events`, `note_revisions`, `context_corrections`) are never updated or deleted by regular code.

## Shared configs - don't duplicate

- **Email accounts:** the `email_accounts` table (IMAP only, signed in by password or by OAuth2; the app sends no mail), managed from `/settings/email-accounts` and loaded by the async `loadEmailAccounts()` in `src/config/email-accounts.ts`. The physical columns `smtp_host`, `smtp_port`, `smtp_secure` and `aliases` still exist but are no longer declared or read (drop is open work in `docs/todo/later.md`). Both the pipeline and the Context Builder use it; never create a separate email config in `context-builder/`.
  - `kind` is `personal | work | news | spam` (default `personal`; `email_accounts_kind_ck`; meaning in `src/config/mailbox-kinds.ts`, effect in `docs/newsletter-sources.md`). Migration 0017 added it and mapped the old `is_news_account` flag to `news`; 0018 dropped the flag. Phase 2 records the kind that applied in `extracted_json.mailbox` of a personal mail, which the gate and Section 2 read.
  - `auth_kind` is `password | google | microsoft` (default `password`; `email_accounts_auth_kind_ck`). Exactly one secret per row (`email_accounts_credential_ck`): a password mailbox has `password` and no `oauth_refresh_token`, a Google or Microsoft one the reverse. `password` is nullable since migration 0016.
  - `password` and `oauth_refresh_token` are AES-256-GCM ciphertext (`src/config/crypto.ts`), keyed by `CONFIG_ENCRYPTION_KEY`, a per-machine secret in `.env` and never in the table.
  - `oauth_error` (the provider's error code, `^[a-z_]{1,64}$`) and `oauth_error_at` are set together, only on an OAuth row, once the provider refused the grant (`email_accounts_oauth_error_ck`); the dashboard shows "Reconnect needed". A reconnect or the next successful token refresh clears them.
  - `disabled_at` (nullable, migration 0019): set while the mailbox is switched off, so it also says since when. `loadEmailAccounts` leaves such rows out without decrypting their credential (neither the briefing run nor the Context Builder reads them), and `hasEmailAccount` does not count them, so a non-owner account with every mailbox off has no harvest. Switching does not touch `updated_at`, which means "connection settings changed" to the health status. Mail that arrived while a mailbox was off is not caught up: the next run reads from the last completed run as always.
  - The dashboard writer (`dashboard/src/lib/server/emailAccounts.ts`) is write-only for secrets: a saved password or refresh token is never read back or shown, only replaced, and it is the writer of everything the person edits. The one deliberate second writer is `src/config/email-oauth-state.ts` (token state only: a rotated refresh token and the error pair), because only the process that redeems a refresh token sees the provider rotate or revoke it. Don't add a third.
- **Newsletter sources:** `newsletter_sender_rules` and `rss_feeds`, managed from `/settings/newsletters` and loaded by `src/config/newsletter-sources.ts` and `src/config/rss-feeds.ts`. The pipeline reads the current rows at the start of each run. `rss_feeds.last_error` and its timestamp show the latest fetch failure; a successful fetch clears it.
- **Source enable/disable and delete** are dashboard-only writes straight to Postgres (`dashboard/src/lib/server/sources.ts`); the pipeline server has no endpoint for either.
  - `setSourceActive` upserts `source_quality`.
  - `deleteSource` (from `/sources/[name]`) removes the source from `source_daily_scores`, `source_quality`, `rss_feeds` and `newsletter_sender_rules` in one transaction. A later mail from the same sender starts a fresh entry with default trust and no score.
  - `raw_items`, `extractions`, `feedback_events`, `ingest_drops` and `daily_reports` are kept on purpose, so past reports and provenance do not change. Because a source's lifetime stats and delivery list are computed from them by source name, a re-created source's detail page shows its old deliveries.
- **DB:** `src/db/index.ts`. Re-export everything from there and never open a new connection elsewhere.
- **Search columns are not in the Drizzle schema.** `daily_reports`, `extractions` and `notes` each carry a generated `search_tsv` tsvector with a GIN index, used by `/api/search`. They live only in `src/db/search-columns.sql` (idempotent `ADD COLUMN IF NOT EXISTS ... GENERATED ALWAYS AS ... STORED` plus the indexes), because declared in the schema each tsvector would come back in every `select()` row. A database built from `src/db/schema/` alone needs that file applied, or `/api/search` fails with "column does not exist". The db-test harness applies it after the exported schema.

## Tenancy (owner-only activation applied to production)

Production has the tenant layout since 2026-12-03: `migrations/0001` to `0004` and `0006` to `0013` are applied, 0005 and 0014 (builds on 0005) were skipped by the cutover and applied on 2026-12-08 by `session-lookup.ts`, and `schema_migration_skips` is empty. `migrations/0015_drop_jev_decisions.sql` (dropped the retired `jev_decisions` table and two retired `prompt_versions` rows) was applied on 2026-12-13 and `migrations/0016_email_account_oauth.sql` (the OAuth columns of `email_accounts` above) on 2026-12-22, `migrations/0017_email_account_kind.sql` and `0018_drop_news_account_flag.sql` (`email_accounts.kind` replaces `is_news_account`) and `0019_email_account_disabled_at.sql` (`email_accounts.disabled_at`) on 2026-12-24, so the ledger is 1 to 19 (`docs/operations.md`). `cutover.ts` applied them in one transaction after backfilling every row to the sole owner (the owner user id is recorded in the database only), and the owner bridge (`user_id NOT NULL DEFAULT nullif(current_setting('app.user_id', true),'')::uuid` plus `ALTER ROLE ... SET app.user_id`) let unconverted legacy code run under forced RLS (runbook in `docs/operations.md`). No legacy code is left in master: every access names its account, and the bridge was removed from production on 2026-12-05 (`remove-bridge.ts`; no `user_id` default, no pinned role). A note created with a client id needs the account-scoped primary key (true in production after the cutover).

- `users` is the account table. Every account table carries `user_id` (`ownerId()` in `tenancy.ts`), nullable in the Drizzle schema because 0001 only expands; 0003 enforces it `NOT NULL`.
- Row-level security is enabled and `FORCE`d on every account table, with private owner policies and no unscoped NULL access. 0004 replaces singleton and global keys with owner-scoped ones (`daily_reports` unique on `(user_id, report_date)`; 0012 does the same for note ids), and foreign keys reject cross-owner assignments. Opaque historical JSON and text references carry no foreign key: callers must scope them.
- The Web login reads a session only through the execute-only lookup function of 0005 (fixed search path, separate no-login owner role), never from `auth_sessions` directly. Migration 0014 adds execute-only functions on the same roles: `pidra_auth.resolve_credential(credential_id, rp_id)` (account from a discoverable passkey), `find_account(email)`, `list_accounts()` and `create_account(email)` (the only way to create an account: role `user`, status `active`, e-mail verified). The owner cutover skipped 0005 and 0014 (`--skip=5` implies 14; they need a superuser and two isolated roles); `scripts/migrations/session-lookup.ts` printed the one superuser script that added both, run in production on 2026-12-08 (`docs/operations.md`, "Per-account sign-in"). The dashboard code resolves every session and passkey through these functions and `bun run deploy` refuses without them.
- Run foreign keys have no `ON DELETE` action yet; account deletion works around that, retention will need it (`docs/todo/later.md`).
- `src/db/search-columns.sql` is superseded by 0006 on a migrated database (per-account GIN indexes).

## Pipeline data

- `raw_items`: all ingested content before processing, including one delivery per news desk per day (`source_type = 'web_news'`, the desk's queries and consulted URLs in `raw_content`).
- `extractions`: the extraction stage's structured output per item, with effective relevance, the Phase 3 gate verdict (`gate_passed`, `gate_reason`, `gate_detail`) and the Section 1 handoff (`synthesis_handoff`, `synthesis_order`). A news story carries its checks in `extracted_json.validation`.
- `ingest_drops`: mail the IMAP ingest discarded before it became a `raw_items` row, with the rule that discarded it.
- `daily_reports`: one row per report date: the markdown (`full_report`, the source of truth), its parsed form (`report_json`, nullable by design), summary, counts and token/search figures.
- `pipeline_runs`: one row per run (`running | completed | failed`), with `failed_step` and `step_errors` (JSONB array of `StepAttemptError`). `audio_cost_usd` (double, default 0) is the estimated cost of speaking that date's report, kept apart from the run cost.
- `pipeline_run_steps`: span tree per run (`parent_id`, `step`, `attempt`, timing, own tokens, AI calls, searches, flex retries, `detail` JSONB), written by `src/util/trace.ts`. Absent for runs before 2026-10-01; deleted with the run.
- `run_candidates`: per-run candidate ledger for evaluating what the pipeline did with each story, written by `recordRunCandidates(runId, date)` (`src/evaluation/run-candidates.ts`) in a `candidate-ledger` span right after Phase 6. One row per newsletter claim and `web_news` story of the run date (personal items excluded), unique on (run, extraction). Snapshots the gate verdict and detail, synthesis handoff and order, the News editor input position (`news_editor_order`, one-based, `web_news` that passed the gate only, derived with `ordered()` from `src/news/format.ts`), citation (`included_in_report`) and the `candidateOutcome` classification from `src/evaluation/baseline.ts`. Deliberately no foreign key to `extractions` (a Phase 2 rerun deletes those rows and the trail must outlive that); ids and verdicts only, no source text. A repeat refreshes the verdicts; a write failure warns and never reaches the pipeline. Applied to the production DB on 2026-10-07 (raw apply); it fills from the next pipeline run. `scripts/baseline-export.ts` (the review exporter, `bun run baseline:export`) reads the frozen verdicts from this table when the run has rows and falls back to live extractions for older runs; headline, key claim, topic and feedback still come from live extractions joined by extraction id. Its snapshot is `formatVersion` 2, with a top-level `verdictSource` (`"ledger"` | `"live"`) and a `newsEditorOrder` per candidate (null for live fallback).
- `active_topics`: running story summaries, giving continuity across days.
- `brave_daily_usage`: unused, the former shared daily count of Brave calls; to be dropped by a later migration. The count is now per account on `user_settings` (`brave_calls_day`, `brave_calls`, capped at 30 by CHECK), next to the account's encrypted `brave_api_key` (`docs/operations.md`, "Per-account daily allowances"; migration 0022).
- `user_settings` also holds the news home (`home_country`, `home_city`, `home_region`, `also_countries`, all null while unset; migration 0020).
- `user_settings.package` (`mail`, `news` or `pro`, default `news`, CHECK; only `setPackage` writes it) is what the account may use, and `agent_messages_day` / `agent_messages` count today's assistant messages (only `src/usage/account-budget.ts` writes them). Migration 0023 (`docs/operations.md`, "Account packages").
- `launch_signups`: the public homepage's launch list (`email` primary key, lower-cased by CHECK, and `created_at`). A platform table like `brave_daily_usage`: visitors have no account, so no `user_id` and no row security. Only `dashboard/src/lib/server/launchList.ts` reads and writes it, and the operator empties it from `/admin` after the launch email. Migration 0024, not yet applied to production (`docs/operations.md`).
- `context_builder_runs`: one row per harvest, with the `document`, the `progress` snapshot (only while running; migration 0021) and the run's `error_log`.
- `report_actions`: the quick actions a report offers, with state `proposed | running | done | failed | queued | dismissed`, or `discarded` with the reason code that threw a proposal out.
- `report_audio`: the spoken report, one MP3 (`audio`, bytea) per chapter, primary key (`report_date`, `chapter_key`, `variant`). `chapter_key` hashes the chapter's spoken text; `variant` is `model:voice`, so changing either speaks again instead of serving stale audio. Also `duration_ms` (exact, from the MP3 frames) and `chars`. Written only by `src/audio/store.ts`, never touches `daily_reports`. About 9.6 MB per fully cached report; rows older than 30 days are dropped when a chapter is generated, the day just spoken excepted.

## Questions

- `questions`: the standing queue.
  - `status`: `open | answered | dismissed | resolved | merged`. `kind`: `item | review | chat | context` (chat asked by the assistant; context raised by question discovery; review no longer created).
  - Also holds the mails behind each question, earlier wordings in `history`, and the reason a question was closed.
  - `answer_status` (`running | done | failed`), `answer_outcome` and `answer_conversation_id` record what the assistant did with the answer; they are null for open, closed-without-answer and review questions.
- `question_events`: append-only outcome log, one row per asked / reasked / rewritten / answered / dismissed / reopened / merged / resolved / dropped event with its reason, so history survives a later event overwriting `questions.status_detail`.

## Contacts and sources

- `contacts`: the email sender directory (not a general address book); a check constraint requires the address to look like an email. `removed_at` marks a contact the owner had removed (row kept and locked, every reader skips it, reverting the correction clears it).
- `source_quality` / `source_daily_scores`: per-source trust scores and 30-day rolling history.

## Context and corrections

- `standing_context`: gone, dropped after its rows were copied into `notes`. Older `context_corrections` rows may still carry `target_kind = 'standing_context'`.
- `context_builder_runs` / `context_builder_indexed_items`: Context Builder run history (including the harvested document itself, on `document`) and per-item index state used for delta detection on re-runs.
- `context_corrections`: append-only correction layer over the harvested context; injected into both synthesis prompts and authoritative over them.
- `notes`: user and system notes, scoped `global | intel | personal | contact | search`; editable in place, soft-deleted via `deleted_at`, optional `expires_at` (live through that day; readers skip expired notes), optional `active_from` (first live day), `steps text[]` (pipeline steps that load it, empty = all its scope reaches) and `applies_to jsonb` (`{senders?, entities?, keywords?, mailboxes?}` narrowing to an item; semantics in `docs/architecture-rules.md`). `created_by`/`updated_by` can be `harvest`. `source_question_ids` lists the review question(s) a note was absorbed from (empty otherwise). `source_key` (unique where set) is the identity of a note the Context Builder seeded from Keep (`keep_rule_<note id>`); such a row is never purged from the trash, so a deleted rule is not seeded back.
- `note_revisions`: append-only pre-change state per note mutation, with the skill execution and conversation that caused it; drives undo and the history sheet on `/notes`. Also records the previous targeting in `previous_steps text[]`, `previous_applies_to jsonb` and `previous_active_from date`; `previous_steps` null marks a revision that predates targeting, and reverting it leaves the note's targeting alone.
- `note_loads`: `(note_id` fk `notes` on delete cascade, `step`, `run_date)`, primary key on all three. One row per note, step and day it was actually used by a pipeline stage, so a rerun does not inflate it. Written only by `src/notes/loads.ts` (a per-run log rather than a counter on `notes`, so `src/notes/store.ts` stays the only writer of `notes` and "not loaded in 30 days" is a plain query). Tracking began with its introduction, so for the first 30 days "never loaded" also covers notes with no history yet.

## Assistant, skills and settings

- `chat_conversations` / `chat_messages`: the assistant's transcripts, with the page context each turn was taken on and the provenance trail for every change it made.
- `skill_executions`: audit log for every skill call (bridge, pipeline, chat, quick actions), including rejections.
- `disabled_skills`: skills switched off from `/skills`.
- `enabled_skills`: unused. It held the opt-in switches of the removed `send_email` skill; the table still exists in the database and the tenancy catalog but nothing reads it (`enabledSkills` in `src/db/schema/config.ts` is marked "Unused"). Dropping it is open work in `docs/todo/later.md`.
- `prompt_versions`: versioned prompts, one active per section at a time.
- `user_settings`: one row per account (primary key `user_id`; the old `id` column is a leftover default) of preferences: `ui_language` and `content_language` as two-letter codes, `CHECK`-constrained so free text is impossible. Read through `src/settings/store.ts`, which resolves each code against `src/config/languages.ts` and falls back to the default for a missing row or a retired code.
- `feedback_events`: explicit +/- ratings and implicit behavioral signals per extraction.

## Auth and notifications

- `auth_credentials`, `auth_pin`, `auth_sessions`: passkeys, the PIN hash and hashed session tokens (see `docs/security.md`).
- `push_subscriptions`: Web Push (VAPID) subscriptions for the installed app.
- `notification_reads`: acknowledgements for dashboard notifications, which are projections of reports, open questions and pipeline runs.
