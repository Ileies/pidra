# Local Phase 1 rehearsal

See [local acceptance and handoff](LOCAL_ACCEPTANCE.md) for the current test start and activation boundaries.

Run from the repository root with Bun and PostgreSQL 17 tools available:

    bun --no-env-file scripts/migrations/rehearse.ts
    bun --no-env-file scripts/migrations/rehearse.ts --through=13 --enforce
    bun run test:db tests-db/tenant-schema-migrations.test.ts tests-db/tenant-report-store.test.ts tests-db/tenant-prompt-store.test.ts tests-db/tenant-settings.test.ts

These commands start an isolated local cluster, migrate an immutable schema-only legacy fixture and destroy it. They take no service URL and need no keys. The rehearsal seeds only fictional rows and accounts. No production rollout is implemented by these commands.

- 0001 expands the legacy schema without switching modes. Its nullable owner means not yet assigned, never visible to a new reader.
- 0002 takes a separately provisioned sole verified active owner admin. Every historical reader row stays private, including RSS/news configuration, reports, analyses, sources, and old prompt overrides. No shared historical material.
- 0003 adds enforced ownership, private row policies and no unscoped NULL access. 0004 changes singleton conflicts to tenant-specific keys, and relational foreign keys reject cross-user assignments. 0005 adds the execute-only session resolver with a fixed search path and separately provisioned no-login roles. 0006 migrates the previously manual search columns and adds per-account GIN indexes (bundled PostgreSQL `btree_gin` in the disposable test cluster). 0007 adds private audio jobs and per-attempt measurements; 0008 adds private provider attempts for verified account runs, without any global-quota privileges. 0009 adds account-private jobs and one durable slot per scheduled local day, without granting new roles or installing a scheduler. 0010 binds a scheduled slot and the published report version to the same account, day and exact pipeline run. 0011 adds private per-mailbox success watermarks, without backfilling unverified history. 0012 replaces globally unique note IDs with the same IDs keyed by their owner and rekeys the note loads; both existing history links stay composite and cascade within one owner. There are no foreign keys for opaque historical JSON or text references: callers must scope them.
- 0013 adds the gated, private invitation/recovery digest store. It adds no role grants and does not change existing authentication.
- 0014 builds on 0005's two roles: execute-only `pidra_auth.resolve_credential` (a passkey id finds its account at login), `find_account`, `list_accounts` and `create_account` (the operator's account directory). The Web login still reads no table; cross-account reads exist only inside these functions. The owner cutover skips it together with 0005 (`--skip=5` implies 14), and `scripts/migrations/session-lookup.ts` prints the one superuser script that adds both to a live database.
- 0015 is not a tenancy step: it drops the retired `jev_decisions` table and deletes the two retired `jev_news_impact` / `jev_news_novelty` rows from `prompt_versions`. Applied to production by hand on 2026-12-13.
- 0016 adds the OAuth columns of `email_accounts` for Gmail and Outlook mailboxes. Applied to production by hand on 2026-12-22. A fresh cutover applies 0015 and 0016 with the others (14 migrations with `--skip=5`, ledger 1-4, 6-13, 15, 16; `docs/operations.md`).
- No shared feed is enabled. New readers may receive separately reviewed neutral prompt defaults only; existing owner overrides never become defaults.
- Keeping the database transaction open across an LLM or network call is not allowed. The synthetic briefing integration checks connection release, same-day owner isolation, atomic publish, retry and sanitized provider errors.
- Existing routes still run in legacy mode by default. The local API opt-ins below do not switch scheduling or workers. The static inventory rejects new unscoped accesses and explicitly tracks the legacy surface:

      bun run scripts/check-tenant-scope.ts
      bun run scripts/check-tenant-scope.ts --require-all-scoped

  The second check must fail until every identified legacy path has been converted. RLS/isolation tests and a reviewed bootstrapped user identity are additional requirements, not implied by the parser.

## Staged runtime and device profile checks

The PostgreSQL pilots now cover verified-account credential/PIN and post-login session management, separate mail and newsletter configuration, harvest document/index selection, report and note mutations, full offline snapshots and audio sections. The shared feed stays off. No connector or TTS provider is involved in tests.

Run the account-switch browser test from `dashboard/`:

    bun run test:offline-profiles

Optional browser smoke for the real local session lookup and cookie switch, from the repository root:

    PIDRA_SESSION_BROWSER=1 bun run test:db tests-db/dashboard-session-resolution.test.ts

The two Chromium tabs exercise the real local IndexedDB profile store. It keeps the currently verified device copy through network loss; an account switch, logout or recognized expiry clears that mirror atomically. A stale tab cannot apply its server result to the next active profile. Pending drafts and failed writes are parked by original account and cannot read or send across accounts. They return only under that same verified profile. This does not claim cryptographic protection against a person with browser developer/storage access, or erase data remotely while the device is disconnected.

The existing single-owner browser storage and routes are unchanged. The staged request handlers now resolve the HttpOnly cookie through the execute-only lookup. Same-origin note replay rechecks the account before dispatch and does not send an old account’s note under a different cookie. Before activating the account-profile path, bind the page and service worker to the same profile-generation guard, fence all remote intent routes, and move any pre-cutover queue only after positively identifying the legacy owner. Do not assign an unbound legacy queue to whichever new account signs in first. The staged full snapshot opts out of server/HTTP caching; the default process-wide snapshot route is unchanged.

For the real SvelteKit routes under the narrow auth boundary, run from the repository root:

    PIDRA_TENANT_ROUTE_BROWSER=1 bun run test:db tests-db/dashboard-tenant-route.test.ts

The fixture starts the actual Vite server on loopback. Its explicit allowlist covers the offline snapshot, language settings, report-read receipts, navigation badges, archive search, extraction metadata, on-demand raw source, extraction ratings, and private read-only pipeline status. Dev mode is mandatory; the database must have a temporary harness login and name. Incorrect opt-in returns 503 before either database path can run. Every staged request resolves the HttpOnly cookie and matches the profile header; writes also require the same origin. The test switches accounts in Chromium, checks that a stale tab cannot read or write, tries mixed-account search and extraction IDs, and checks a concurrent rating replay only retains one explicit rating. Raw mail bodies appear only on the authenticated, same-account on-demand route. Legacy contracts are separately tested with the flag off.

Stage 5 grants the Web login an execution capability, not a way to list sessions. The function owner is a separate no-login, non-superuser role constrained by narrow RLS policies and column privileges. Only a single matching active session can return its account and expiry; the bearer and its digest never go in the response. Every request revalidates the session, so expiry or committed revocation blocks the next call. A database outage is not reported as logout, and request/database handling never extends a device lease by itself. Any future rollout must verify the Web login has no pre-existing table owner, inherited broad table grants, or bypass privileges. The current single-owner routing and device write path are not switched by this rehearsal.

Do not apply these migration files to a service. Enabling production roles, real owner/credential migration, a backup-and-restore rehearsal with owner authorization, and publishing/deployment require separate gates and approval.

## Visible briefing and notes pages (local fixture only)

    PIDRA_PROFILE_PAGES_BROWSER=1 bun run test:db tests-db/dashboard-profile-pages.test.ts

The browser rehearsal enables a second explicit Vite development flag, `VITE_PIDRA_LOCAL_PROFILE=1`, on a disposable loopback origin and database. A data-free shell asks the real `/api/offline/profile` for a lease from the HttpOnly cookie. It pins that account and device generation for the tab. It does not open the previous single-owner mirror/outbox, start the legacy assistant/bridge, or fall back to an old route. An independently verified account switch or recognized expiry/revocation closes the old view and wipes the content mirror; queued and failed drafts stay bound to their original account. A disconnect cannot detect a remote revocation.

The Chromium check first loads the pages online, then checks a full browser reload offline, two account switches, and queued note replay. It also follows the real private worker on the same pending report date in two synthetic accounts. The stages publish their own generated reports independently and Chromium displays the finished report without reloading or exposing the other account's status or contents. No run trigger or raw exception details are enabled. The fixture worker can retain the already warmed shell, static modules, and explicitly stamped anonymous routing metadata; it never retains a profile, snapshot, raw source, settings, or write response in HTTP Cache Storage. Reports and notes are stored in the account store on this device only. Use a fresh loopback origin during rehearsal, not an origin where the original worker is already installed. Notes on fixture accounts support account-fenced offline creation, edits, soft deletion, and restore. The same browser ID can exist in two accounts after 0012. A scoped create retry returns the caller's current note without resetting an edit or resurrecting a deletion. An earlier schema refuses client IDs before touching any note. No old browser queue is read or migrated. Existing production logout/passkey flows, history, bulk actions and the unstaged bridge remain unchanged.

## Audio claim and usage rehearsal

    bun run test:db tests-db/tenant-audio-store.test.ts tests-db/tenant-audio-jobs-schema.test.ts tests-db/brave-quota.test.ts
    bun test tests/openai-rules.test.ts

There is still no production tenant audio route. The staged store uses a short committed claim on (account, report date, chapter hash, model/voice), before any speech call. Another worker cannot start a duplicate while that claim is open. A cache hit creates no provider attempt; replay uses existing bytes. The provider wrapper used by the staged store has no hidden SDK retries: each explicitly retried send gets its own account-owned receipt. The old single-owner speaker's behavior, prices, limits and provider configuration are unchanged. All rehearsal speech is mocked.

Provider-attempt rows carry timing, input length, observed output duration and an estimated cost when available. A failed attempt has unknown cost, not zero. A process may die before we can tell whether a prepared attempt actually reached the provider; its unresolved receipt remains visible. A successfully rendered but obsolete chapter keeps these receipts without publishing audio or crediting usable minutes. Published duration has its own durable record and survives audio cache eviction. This is measurement only, not an invoice, entitlement rule, customer balance, or historic backfill. Running/failed claims deliberately aren't auto-reclaimed at this stage. No final crash recovery, uncertain-provider reconciliation, or regenerated-archive charging policy is selected.

## Provider measurement on an authenticated run

    bun run test:db tests-db/tenant-model-usage.test.ts tests-db/run-provider-attempts-schema.test.ts tests-db/brave-quota.test.ts
    bun test tests/openai-rules.test.ts

The local runner hands its explicit account/run capability to the draft callback. The scoped Responses adapter records each dispatched attempt, incl. the known retry schedule and additional attempts after incomplete structured responses. Each settled successful SDK response may report input, cached input and output token counts, and service tier. Missing usage and unconfirmed provider cost are unknown, not zero; HTTP errors retain only the status where available. An unresolved pre-send receipt cannot prove the provider received the request. Ledger traffic commits separately from model callbacks. Job completion/failure does not erase known attempts, and a stale or mismatched run cannot start a new attempt.

No prompt, search query, body, credential, estimated price or customer charge is stored. The legacy text-model callers are unchanged. Existing run/report/trace summaries are separate operational views, not extra events to add to this ledger. Legacy scheduled stages, chat, Deepen, non-briefing jobs and any caller not given the verified run capability are not covered by this prototype.

Brave's existing platform table is still the global atomic ceiling: one claim per app-level send (including each retry), 30 per UTC day. Migration 0008 alone does not add per-account Brave sends or grant access to that table. A future narrow quota operation can commit the global reservation and its metadata receipt together; a rejection at the cap would then produce neither a receipt nor an HTTP attempt.

## Private extraction from the real pipeline stage

    bun run test:db tests-db/tenant-private-extraction.test.ts

The fixture calls the existing Phase 2 transformations through the account-scoped worker. The rehearsal entry requires `PIDRA_TENANT_EXTRACTION_FIXTURE=1` and checks the database destination captured by the pipeline's adapter against the exact disposable loopback login/database pattern. The mock model, neutral fixture defaults, and synthetic downstream draft are explicit inputs; the rehearsal has no default provider or connector.

The extractor reads only the run's owned rows and context. It sends only supported items from enabled sources with that account's matching live notes, active contacts, and login-specific custom instructions to the injected model. Existing web-desk inputs stay out of this extraction path. The test role cannot read the mail password column. A same-date run for another account with equal message IDs and login strings proceeds independently; a duplicate running job for the same account does not start. No connection holds a transaction at the model call. The writer verifies the same owned raw row and its unchanged inputs under a short row lock, retains existing successful IDs, and atomically replaces its own failed placeholders. Shared feeds, the legacy runner and providers are not switched. The downstream draft is still a fixture; this is not the complete tenant pipeline.

## Connected private briefing rehearsal (extraction → gate → synthesis → dashboard)

    PIDRA_PROFILE_PAGES_BROWSER=1 bun run test:db tests-db/dashboard-profile-pages.test.ts

The second entry on the same explicitly gated fixture worker takes mock extraction and synthesis functions, not a prebuilt report. It evaluates its own current-day private source material using the same gate, trust calculation and Section 1 ordering as the single-owner pipeline. It reuses the existing Section 1/2 JSON contract and report headings, stores only references actually offered to the relevant section, discards generated SYSTEM blocks rather than executing them, and publishes the marked citations, report and completed run in one scoped transaction. A forged selection that contains a row from another owner aborts publication. Failures leave no new report.

This test uses the real local Vite dashboard, two HttpOnly test sessions, the real worker and a disposable PostgreSQL database. It checks that B sees its own report while A waits in synthesis with no database transaction open, and that A's new private report appears on its already open page. The connected path has no live scheduler, mail connection, provider, shared/news feed, old harvest, standalone history, Quick Action, or other Phase 6 memory writes. Those are not implied by this slice; the normal worker/default production path remains unchanged.

## Clocked local briefing dispatch

    bun run test:db tests-db/tenant-scheduler.test.ts
    PIDRA_PROFILE_PAGES_BROWSER=1 bun run test:db tests-db/dashboard-profile-pages.test.ts

The local adapter requires a captured disposable worker DSN and both
`PIDRA_TENANT_SCHEDULER_FIXTURE=1` and `PIDRA_TENANT_EXTRACTION_FIXTURE=1`. The synthetic
harness supplies one pre-provisioned account and its IANA zone per call. No roster scan,
background loop, systemd unit, bridge route, or real provider is used. The 06:30 local slot
can be queued late on the same local day; this does not replay a previous day after an
outage. Account eligibility (verified, active, not deleted) is checked when enqueuing and
before taking work. No entitlement rule is inferred.

The Postgres daily slot survives new processes and terminal outcomes. A worker claims
the due row with `FOR UPDATE SKIP LOCKED` inside a short scoped transaction and releases it
before running the same private briefing pipeline. A queued slot is not a running
pipeline and a blocked or failed slot does not mean a report was published. Queue failures
use fixed codes, not model or database text. If interrupted after claiming, the queue
holds the uncertain slot; it does not automatically repeat a potentially incurred model
call. An explicit reconciliation can settle a held job only if its exact account/date/run
match the currently committed report version. The publication marker is written in the
same transaction as the report and cleared on a payload rewrite, even if the text is
byte-identical. Unknown, mismatched and unpublished runs stay held. This operation cannot
enqueue, reclaim or call a model. Multi-day catch-up, policy for jobs with no exact
publication proof, configurable delivery times, global dispatch/worker provisioning and
production cutover remain separate decisions.

## Private RFC822 intake on the local scheduled path

    bun run test:db tests-db/tenant-imap-ingest.test.ts tests-db/tenant-scheduler-source-intake.test.ts
    PIDRA_PROFILE_PAGES_BROWSER=1 bun run test:db tests-db/dashboard-profile-pages.test.ts

With the additional `PIDRA_TENANT_IMAP_FIXTURE=1` gate, the local worker can accept
trusted mock mailbox callbacks returning synthetic RFC822 buffers. It selects the exact
owned mailbox IDs and a metadata-only projection. It loads that account's newsletter rules
and each mailbox's own last confirmed fetch, then releases the connection before fetching
or parsing. The checkpoint moves forward only when that specific mailbox's snapshot
commits (including a successful empty snapshot); a completed briefing with a mailbox
warning, another mailbox, and another tenant cannot advance it. The existing one-to-three
day lookback still bounds recovery. A missing checkpoint uses the ordinary one-day start;
no earlier successful fetch is guessed or backfilled.
The existing IMAP parser, email cleaner, classification and drop reasons are shared;
there is no live transport, credential read/decryption, RSS/sharing, or unsubscribe
detection (including the original model fallback). One bounded write transaction per
successful mailbox stores private items and replaces that mailbox's private drop rows.
Stable Message-IDs deduplicate against the same reader's previously ingested rows, never
another reader. A concurrent repeat cannot duplicate items. The test seam requires a
stable Message-ID for accepted samples; handling real mail without a stable ID is not
decided here.

One mock mailbox outage becomes a fixed, account-local warning on the real report
screen while successful mail continues. Transport or parser exception text never reaches
the report, trace, or journal. If all supplied mock mailboxes fail, the run fails before
extraction/synthesis. The two-account Chromium test pauses one transport and another
account's model and asserts no database transaction remains active. The default
single-owner job and actual beta private-mail handling are not activated here.

## Private primary-calendar rehearsal

    bun run test:db tests-db/tenant-calendar-ingest.test.ts tests-db/tenant-scheduler-source-intake.test.ts
    PIDRA_PROFILE_PAGES_BROWSER=1 bun run test:db tests-db/dashboard-profile-pages.test.ts

The staged worker has a separate `PIDRA_TENANT_CALENDAR_FIXTURE=1` gate and a
synthetic event-list callback, not a Google client. It uses the existing primary-calendar
request (next seven days, recurring instances expanded, start-time order, maximum 50)
and the existing event projection, without an OAuth or provider connection. The callback
runs before any calendar transaction. The scoped write refreshes same-owner external IDs,
without affecting another account with the same ID. Only IDs returned from this refresh
can be read back into this same account/day's Section 2 prompt. Section 1, shared sources,
tasks and real beta consent/visibility policies are unchanged.

A simulated outage produces the existing private source warning, not a raw provider error
or stale prompt data. Healthy synthetic mail can still produce its briefing. Actual retention,
provider visibility and real-account access aren't implied by this fixture.

## Local passkey-to-session rehearsal

    PIDRA_TENANT_LOGIN_BROWSER=1 bun run test:db tests-db/dashboard-fixture-login.test.ts

The browser test pre-provisions two synthetic account UUIDs, two resident virtual
WebAuthn credentials and separate synthetic PIN hashes in a disposable database. On that
development origin only, the existing `/login` page challenges and verifies the passkey,
then asks for its own account's PIN. The same challenge and short-lived PIN-step cookie
rules still apply. Full authentication issues the existing secure HttpOnly opaque cookie;
only its digest is written. The browser-facing role can insert but cannot read
`auth_sessions`; every protected request still uses only the exact-digest resolver.

The additional `PIDRA_TENANT_LOGIN_FIXTURE=1`, exact `localhost` RP and loopback origin,
local profile opt-ins, fixture DSN, and an in-memory server-side map from the two synthetic
credential IDs to the two account UUIDs are all required. POSTs must be same-origin.
The map is not a production credential discovery or provisioning mechanism. The login page
and auth payloads are not cached, and bootstrap, registration and auth management remain
outside this particular login test. It revokes an issued session at the fixture DB boundary
and checks that the next request fails closed. See the separate access rehearsal below for
local invitations and recovery.


## Local closed-beta invitation and passkey recovery

    bun run test:db tests-db/tenant-beta-access.test.ts
    PIDRA_TENANT_ACCESS_BROWSER=1 bun run test:db tests-db/dashboard-beta-access.test.ts

This rehearsal starts with two pre-created, verified fictional accounts and synthetic
PINs. The trusted test harness issues random one-time invitation/recovery codes with an
explicit expiry. Only the digest is stored; the fixture `/login?access=1` accepts the
code in the request body and verifies a fresh passkey in Chromium. A code is not an
authenticated session. The account must still use the existing passkey → PIN sign-in.

Migration `0013` adds a gated, forced-RLS account store with no public or production
role grant. Recovery replaces the passkeys and revokes sessions only for the exact
account, in the same commit that uses the code. Starting, abandoning, or failing the
ceremony has no effect on existing credentials or sessions. The browser role does not
receive session-table read permission. Tested: rollback on replacement failure,
concurrent reuse, expiry, replay, recovery of A without signing B out, and rejection of
a pending old-key login after recovery commits.

Access endpoints require explicit fixture flags, exact localhost and disposable
PostgreSQL, and a server allowlist of exactly two fictional accounts. There is no
public issuance, real invitation delivery, real verification, new PIN rule, or
production authentication change. The in-memory ceremony state is not a production
multi-process design.

The same test signs in an invited account without connecting any sources. Its default
page displays `No report for …`. At a simulated 06:30 Europe/Berlin, the real local
worker completes the account's job and invokes both synthesis mocks on empty inputs.
On reload it renders only the dated `Morning Briefing` heading and a separator: no
briefing entries or source-setup hint. No source was read, no search was made, and no
example report, feed or changed onboarding behavior was introduced.
