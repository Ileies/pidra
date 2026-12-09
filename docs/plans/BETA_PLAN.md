# Private beta plan (2026-12-05)

Goal: invited people can log in to their own account on pidra.de and get their own morning briefing. Status today: data isolation is done and live (every table and code path is per account, the owner bridge is removed). What a user touches is mostly per account in code (login, sessions, the bridge routes); the 06:30 pipeline is still owner-only. Estimates are working sessions.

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
3. Per-user chat and actions. Done in code: the dashboard names the verified account in `X-Pidra-User` on every bridge call and the bridge answers 401 without it, and a shared `PIDRA_BRIDGE_SECRET` header must accompany it (`docs/security.md`, `docs/operations.md` "Account identity"; the secret was set in pronix's `.env` on 2026-12-09; the deploy of that code is what remains). Not covered: the SMS webhook still acts as the owner, and a manual pipeline run or Context Builder start by a non-owner is uncapped (C2).

Visible result: the invitee can set themselves up. Not covered: a new account's briefing still needs a per-account news home (`docs/todo/later.md`), and until C1 the first briefing is started by hand from the report page (uncapped until C2).

## C. The pipeline runs for everyone (about 3)

1. `src/job.ts` loops over active accounts; one account failing does not stop the others.
2. Per-account caps for the shared Brave quota (30 calls a day) and the OpenAI spend.
3. Context Builder per account: a new account has no long-term context, so a first-run build is needed. The dashboard's `contextBuilder.ts` tracks one process-wide run and must track one per account.
4. Notifications per account.

Visible result: each person gets their own morning briefing.

## D. Hardening before real invites (about 1 to 2)

1. Backup and restore covering all accounts (`pg_dump --enable-row-security`).
2. Rate limits on login and invite redemption.
3. Beta terms and privacy text.
4. Account export and deletion.

## Done means

A, B and C complete, plus D1 and D2. About 8 to 10 sessions. Block A alone answers "how do others log in".

## Observation owed

The first bridgeless 06:30 run (2026-12-06), the Sunday 02:00 prune and the owner's passkey login are unobserved (`docs/todo/now.md`).
