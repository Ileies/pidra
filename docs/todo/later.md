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
- **[FEATURE]** Reply option A: a "later reply" template with a delay dropdown (2h/4h/8h/24h/2d/3d/1w) and an AI-generated polite placeholder, previewed before sending via SMTP
- **[FEATURE]** Reply option B: an AI-drafted full reply using contact history, active topics and targeted notes, editable and regenerable, sent via SMTP
- **[INFRA]** `sent_replies` table (message id, raw item id, reply type, sent time, body hash) for audit and dedup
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
- **[INFRA]** `scripts/migrations/cutover.ts` is the production entry point for the owner cutover (`--skip=5` is mandatory and implies 14). Migrations 0005 and 0014 and their two roles (needs a superuser) stay a later step, for the tenant session lookup
- **[INFRA]** Apply the session lookup in production: run the script printed by `scripts/migrations/session-lookup.ts` (0005 and 0014, `docs/operations.md` "Per-account sign-in") as a superuser on pronix, after the owner's explicit approval and a `pg_dump --enable-row-security` backup, in a maintenance window. The per-account login code is merged but must not be deployed before this: `bun run deploy` refuses until `pidra_auth` exists
- **[INFRA]** The bridge routes (`src/server/routes/*`) have no account identity and act as the owner (`ownerUserId()`); decide how the dashboard hands the session user to the bridge before a second account exists
- **[INFRA]** `dashboard/src/lib/server/contextBuilder.ts` keeps one process-wide child handle, so only one Context Builder run is tracked across users; make it per account before a second account can start one
- **[INFRA]** `dashboard/scripts/blackhole/account-profiles.ts` is not wired into `dashboard/scripts/check.ts` (only `test:offline-profiles` and `scripts/migrations/README.md` reference it), and `OfflineProfileStore.queue()` has no caller outside tests and that script
- **[BUG]** `dashboard/src/lib/offline/profile-outbox.ts` treats only HTTP 400, 404, 410 and 422 as permanent; any other 4xx (413, 429, a 403 from an origin check) blocks the whole queue and retries every 30 s, whereas the legacy outbox treats every 4xx as terminal. Decide the policy
- **[INFRA]** `runTenantBriefing` swallows the underlying error and rethrows a fixed message (deliberate, for privacy). Add a safe operator-side diagnostic channel before going live
- **[INFRA]** `local-tenant-imap` stores `ingest_drops.account_id` as the mailbox UUID while `raw_items.account_id` holds the login, and tests assert this. Decide whether to unify before the cutover

- **[REFACTOR]** Move the dashboard from the `postgres` npm package with raw SQL (`sql()` from `dashboard/src/lib/server/postgres.ts`, about 78 call sites in 32 modules) to Drizzle with the shared `src/db/schema` (or Bun.SQL). Deferred, not rejected: a driver swap could silently change value shapes (dates as strings vs `Date`, jsonb parsing, row key order, which feeds the offline snapshot ETag hashes). `tests-db/` now runs the dashboard SQL layer and the snapshot (`server/offline/snapshot.ts`) against real Postgres, so run it before and after the swap. Gain is small (about -15 lines, one dependency and the hand-written row types)
