# Later

See `docs/todo/README.md` for the conventions this list follows.

- **[FEATURE]** Travel-aware home desk: when the calendar puts the reader in another city (a trip, the China pre-trip window in `docs/prompt-tuning-context.md`), cover that city as well as home for the duration. The home desk reads one fixed `NEWS_HOME_*` location today (`src/news/config.ts`)
- **[INFRA]** Bounded, read-only offline snapshots for `/runs` and `/sources`, with a prominent as-of time and an offline label. Keep only recent run history and source trust/active summaries with the latest daily-score date; stale data must never look live. Both routes are online-only today. `/questions`, `/skills` and `/chat` stay online-only because stale question or approval state can cause harmful actions
- **[FEATURE]** Translate the dashboard UI with Paraglide (`@inlang/paraglide-js`, not installed yet in `dashboard/`). Move every hard-coded UI string into message files and make the interface follow `user_settings.ui_language`, which is stored but changes nothing, and the interface-language select on `/settings` stays disabled until this ships. English only to start, and `UI_LANGUAGES` in `src/config/languages.ts` stays short on purpose, since each language is hand-maintained. Also cover strings outside components: nav labels in `dashboard/src/lib/routes.ts`, `labels.ts`, the report's urgency and section titles (display only, the parser keeps those headings in English), the assistant hints in `src/ai/surfaces.ts`, and the questions code writes itself (`stale-context-questions.ts`, `contact-suggestions.ts`, `mechanicalPlan` in `src/questions/plan.ts`), which reach the reader in English whatever the content language
- **[INFRA]** After Paraglide: a script in `bun run check` that compares the message files and fails on any key missing from a language, listing the missing keys per language

## Phase 8: smart reply

Only after all prior phases are stable.

- **[FEATURE]** `reply_monitoring: boolean` per address config block
- **[FEATURE]** A pass in personal email classification deciding whether a mail deserves a reply, flagged on `raw_items`/`extractions`, and a collapsible "Mails worth replying to" dashboard panel (sender, subject, one-line summary)
- **[FEATURE]** GitHub activity (PR reviews, CI failures) by **polling, not webhooks**: a webhook means public ingress, and keeping the skills bridge loopback-only is worth more than the latency saved

## Critical-tier skills

Until both designs below are written and built, `critical` stays "always rejected" in `executeSkill()`.

- **[FEATURE]** Approval flow: explicit owner approval for each consequential action, tied to a preview of the exact operation and inputs. If the inputs change, approve again; never a standing grant
- **[FEATURE]** Execution as a bounded sequential loop: act, observe, then decide the next step, with step limits and stopping conditions, and stopping to resolve an uncertain result instead of blindly retrying. Touches `src/ai/chat/` and `executeSkill()` and needs its own design

## Semantic search over the archive

Start when keyword search has recurring, meaningful misses and the archive is large enough to evaluate retrieval quality. About 60 reports is a review point, not a gate; report count alone does not justify building it. Record representative failures first (for example "that thing about export controls a few weeks ago" when the report said "chip restrictions"); if there are none by then, wait.

- **[FEATURE]** Shape: pgvector inside the existing Postgres, so no second service or source of truth. Embed report *entries*, not whole reports: `report_json` already splits a report into entries with `refIds`, the natural chunk and the link back to the extractions. Hybrid ranking with keyword and vector merged (reciprocal rank fusion is enough), never a replacement: exact-match queries stay exact, and keyword-only is the fallback for any row without an embedding. Backfill existing entries with a one-shot script. All behind the existing `search()` signature, so the UI never learns which backend ranked a result
- **[INFRA]** Evaluate a pinned local embedding model on the server that holds the archive, using representative queries and reliability checks. Archive content stays on that machine. If local quality or reliability falls short, stop and make a separate explicit privacy decision before any cloud embedding service; `store: false` does not replace that decision
- **[FEATURE]** Beyond search: "related reports" on `/topics`, near-duplicate detection for novelty scoring (keyword overlap today), and an "ask my archive" view once the archive is a year deep. Rough estimate: a day for pgvector, embeddings and backfill, half a day for hybrid ranking

- **[INFRA]** Tenant data lifecycle: run foreign keys (`pipeline_runs` and the tables that reference a run) have no `ON DELETE` action, which account deletion and retention need. Decide cascade versus restrict per table before the cutover
- **[INFRA]** Tenant migration prerequisites: 0006 needs PostgreSQL 15 or newer (`btree_gin` on `uuid`); confirm pronix's version before any rehearsal on real data
- **[INFRA]** Phase 2 extraction validation is the stricter `z.strictObject` one (`src/pipeline/tenant-extraction-store.ts`) for every run since the tenant conversion; loosen it so a model adding a field does not fail the daily run
- **[INFRA]** `scripts/migrations/cutover.ts` is the production entry point for the owner cutover (`--skip=5` is mandatory and implies 14).
- **[INFRA]** Chat model spend by a non-owner account is not capped (a manual pipeline run is capped by the daily allowance, a Context Builder start by the cooldown); the per-account Brave cap is a soft in-process layer on top of the 30-call platform quota, and a per-account Brave table would need migration 0016 and updated table counts in `scripts/migrations/cutover.ts` and `remove-bridge.ts`
- **[INFRA]** The SMS webhook (`src/server/routes/sms.ts`) still acts as the owner (`ownerUserId()`); it has no session, so per-account SMS needs its own routing
- **[INFRA]** Per-account news home: `NEWS_HOME_COUNTRY` / `NEWS_HOME_CITY` are process env (`homeConfig` in `src/news/config.ts`), so every account would get the owner's home; move to per-account config. Until then another account's briefing runs without the home news desk
- **[FEATURE]** Google Calendar and Tasks for beta accounts: needs Google's OAuth verification (sensitive scopes, an external wait of weeks; `docs/plans/MULTI_USER_PLAN.md` section 9.3). Until then beta accounts get mail, newsletters and news only, and Google, Keep and GitHub stay owner-only (the context builder's non-mail sources included)
- **[INFRA]** `dashboard/scripts/blackhole/account-profiles.ts` is not wired into `dashboard/scripts/check.ts` (only `test:offline-profiles` and `scripts/migrations/README.md` reference it), and `OfflineProfileStore.queue()` has no caller outside tests and that script
- **[BUG]** `dashboard/src/lib/offline/profile-outbox.ts` treats only HTTP 400, 404, 410 and 422 as permanent; any other 4xx (413, 429, a 403 from an origin check) blocks the whole queue and retries every 30 s, whereas the legacy outbox treats every 4xx as terminal. Decide the policy
- **[INFRA]** `runTenantBriefing` swallows the underlying error and rethrows a fixed message (deliberate, for privacy). Add a safe operator-side diagnostic channel before going live
- **[INFRA]** `local-tenant-imap` stores `ingest_drops.account_id` as the mailbox UUID while `raw_items.account_id` holds the login, and tests assert this. Decide whether to unify before the cutover
- **[INFRA]** Drop the dead mail-sending schema with a migration: the `enabled_skills` table and the `email_accounts` columns `smtp_host`, `smtp_port`, `smtp_secure` and `aliases` still exist in the production database and are unread (the Drizzle declaration of the columns is gone, `enabledSkills` in `src/db/schema/config.ts` is marked "Unused"). The migration must also update the tenancy catalog (`src/db/tenant-catalog.ts`: `LEGACY_TENANT_TABLES` has 37 entries and a test asserts the count) and the cutover scripts that list the table

- **[INFRA]** A labeled evaluation set for judging prompt and pipeline changes against real mornings, instead of by feel. Collect about 14 representative completed mornings (light and heavy, home and world news, repeats, cross-domain stories) and hand-label each story must-cover, useful or unhelpful. Keep a held-out portion that tuning never touches. Track missing newsletter deliveries and failed desks separately from ranking errors, since they are not judgment failures. Use `scripts/baseline-export.ts` (`bun run baseline:export`) with the `run_candidates` ledger to answer, for each sampled story, whether it was never found, failed extraction, failed the gate, fell outside synthesis capacity or was omitted by synthesis

- **[REFACTOR]** Move the dashboard from the `postgres` npm package with raw SQL (`sql()` from `dashboard/src/lib/server/postgres.ts`, about 78 call sites in 32 modules) to Drizzle with the shared `src/db/schema` (or Bun.SQL). Deferred, not rejected: a driver swap could silently change value shapes (dates as strings vs `Date`, jsonb parsing, row key order, which feeds the offline snapshot ETag hashes). `tests-db/` now runs the dashboard SQL layer and the snapshot (`server/offline/snapshot.ts`) against real Postgres, so run it before and after the swap. Gain is small (about -15 lines, one dependency and the hand-written row types)
