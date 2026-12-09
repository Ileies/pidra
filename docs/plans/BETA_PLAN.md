# Private beta plan (2026-12-05)

Goal: invited people can log in to their own account on pidra.de and get their own morning briefing. Status today: data isolation is done and live (every table and code path is per account, the owner bridge is removed). What a user touches is per account in code (login, sessions, the bridge routes, and now every scheduled job, which loops over the active accounts). What is left before an invite is the Brave capacity decision (C2) and block D. Estimates are working sessions.

Not in scope for the first beta: Google Calendar and Tasks for beta users (needs Google's OAuth verification, an external wait). Beta users get mail, newsletters and news.

## A. A second person can log in (about 3)

1. Per-account session lookup: migration 0005 resolver plus 0014 (credential and account lookup). Needs one superuser step on pronix (`sudo -u postgres`) and two no-login roles. Applied in production 2026-12-08 (`scripts/migrations/session-lookup.ts`, `docs/operations.md` "Per-account sign-in").
2. Passkey login that finds the account from the passkey itself (discoverable credentials), so the login page looks the same. The owner's current passkey keeps working. Done in code: `webauthn/verify`, `pin/verify`, `createSession` and `validateSession` no longer use `ownerUserId()`. The production apply from item 1 is done, so only `bun run deploy` is left (its preflight now passes).
3. Invites: create an account and an invite link, the invitee registers their own passkey. Done in code: `bun run account invite|recover|list`, the admin-only `/admin` page and the public `/join` page (`docs/operations.md` "Per-account sign-in", `docs/dashboard.md`).
4. Recovery: add a second passkey from settings, plus a recovery link the admin issues. Done in code: `/setup` adds a second passkey and changes the PIN, and a recovery link replaces passkeys and PIN and signs every session out.
5. Show the signed-in account (email) in settings and next to logout. Done in code (`GET /api/account`).

Visible result: an invited person gets their own empty account. Not built and not part of A: account suspension or deletion UI, and rate limits beyond the per-IP lockout and nginx (block D).

## B. A new account is usable (about 2)

1. Onboarding for an empty account: language, email account, newsletter sources, starter questions. Done in code: the hidden online-only `/welcome` checklist (`docs/dashboard.md`), reached from `/join` after an invite, a `/settings` tile and the empty report.
2. Empty states on every page. Done in code: a first-run report state and an empty `/settings/newsletters`; every server-loaded page and the GETs the mirror depends on are tested against a brand-new account (`tests-db/empty-account.test.ts`). The client-rendered mirror pages (notes, contacts, topics, context-builder, corrections) were checked by reading their `EmptyState` branches, not in a browser.
3. Per-user chat and actions. Done in code: the dashboard names the verified account in `X-Pidra-User` on every bridge call and the bridge answers 401 without it, and a shared `PIDRA_BRIDGE_SECRET` header must accompany it (`docs/security.md`, `docs/operations.md` "Account identity"; the secret was set in pronix's `.env` on 2026-12-09; the deploy of that code is what remains). Not covered: the SMS webhook still acts as the owner, and chat model spend by a non-owner is uncapped (C2).

Visible result: the invitee can set themselves up. Not covered: a new account's briefing runs without the home news desk until a per-account news home exists (`docs/todo/later.md`).

## C. The pipeline runs for everyone (about 3)

1. `src/job.ts` loops over active accounts; one account failing does not stop the others. Done in code: `listJobAccounts()` (`src/pipeline/account-loop.ts`, through `pidra_auth.list_accounts()`) returns active accounts that are the owner or have a passkey, owner first, then oldest first; `forEachAccount` runs them sequentially, logs a failure by account-id prefix and message only, and the job exits non-zero if any failed. Every job uses it: `pipeline`, `feedback`, `source-scoring`, `meta-run`, `prune`, `context-builder` and the new internal `context-seed` (`docs/operations.md` "Cron schedule"). Sequential on purpose: the Brave pacing queue, the shared quota and the memory watchdog are per process.
2. Per-account caps for the shared Brave quota (30 calls a day) and the OpenAI spend. Done in code: an account that has used its daily allowance is a counted skip in the job loop (`BudgetExceeded`), not a failure; a manual pipeline run is capped by the allowance and a Context Builder start by the cooldown. Not covered: chat model spend is uncapped; the per-account Brave cap is a soft in-process layer and the platform quota (a hard 30 calls per UTC day, `brave_daily_usage`) is the only hard limit, so one full briefing (up to 30 calls) uses the whole day and a second account gets no news until the Brave plan and that limit are raised (a migration of the CHECK plus `DAILY_LIMIT` in `src/search/brave.ts`; a per-account Brave table would be migration 0015 and new table counts in `scripts/migrations/cutover.ts` and `remove-bridge.ts`). Set `ACCOUNT_DAILY_AI_BUDGET_USD` with the `AI_COST_PER_MTOK_*` prices before inviting people if a model cap is wanted. Both are the owner's call (`docs/todo/user.md`).
3. Context Builder per account: a new account has no long-term context, so a first-run build is needed. Done in code: the dashboard tracks one run per account, the `context-builder` job covers the owner and accounts with a stored mailbox (update mode where a harvest has completed, a full build otherwise), and after the briefings the `pipeline` job spawns `context-seed` as a child process for accounts with a mailbox and no completed harvest, so a new reader does not wait for the 1st of the month. Its failure never fails the briefing job. The child runs inside the `pidra-pipeline` unit, so the unit lasts as long as the first builds do; a longer timeout or its own timer in the flake is the owner's call (the build is resumable). Not covered: Google, Keep and GitHub are owner-only, so a beta account gets mail, newsletters and news.
4. Notifications per account. Done, no code change needed: `deliver()` in `src/push.ts` and the dashboard subscribe route are already per account (`tests-db/scoped-stores-isolation.test.ts`).

Visible result: each person gets their own morning briefing. Not covered: no per-account news home yet, so another account runs without the home desk (`docs/todo/later.md`); the SMS webhook still acts as the owner. The code needs the `pidra_auth` functions in production (applied 2026-12-08) and no new env var; before the first invite the owner decides Brave capacity (see C2).

## D. Hardening before real invites (about 1 to 2)

1. Backup and restore covering all accounts (`pg_dump --enable-row-security`).
2. Rate limits on login and invite redemption.
3. Beta terms and privacy text.
4. Account export and deletion.

## Done means

A, B and C complete (A, B and C are done in code; C2's Brave capacity still needs the owner's decision), plus D1 and D2. About 8 to 10 sessions. Block A alone answers "how do others log in".

## Observation owed

The first bridgeless 06:30 run (2026-12-06), the Sunday 02:00 prune and the owner's passkey login are unobserved (`docs/todo/now.md`).
