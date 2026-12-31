# Offline mode

The installed app reads the briefing archive, notes, context document and reference tables without a network, and accepts notes and ratings while offline; they land in Postgres through the existing single writers when the connection is back.

The failure it is built for is not a fast error. A weak signal, a captive portal, or `pidra.de` resolving with pronix not answering behind it is a **blackhole**: the request neither succeeds nor fails, and a bare `fetch` waits for the OS connect timeout. DevTools' offline mode is fail-fast and cannot reproduce that, which is how a Questions tap once spun for minutes and ended in "500 Internal Error".

`pidra.de` is publicly reachable behind a login (`hooks.server.ts`) as the security boundary; it was VPN-only before 2026-09-28. The mirror was already designed for a network that cannot be trusted to answer, so that change needed nothing here. Keeping a copy of personal content on the device is the owner's decision of 2026-09-17.

## Mirror and outbox

**The mirror is a cache and the outbox is a queue, never a source of truth.**

- **Store:** IndexedDB (`$lib/offline/db.ts`), filled only from `GET /api/offline/snapshot`. It holds the newest `MIRROR_DAYS = 60` (`#lib/server/snapshotCache.ts`) report dates with their open and done quick actions (never an action's error text), each report's read state (`readAt`, from `notification_reads`), the extractions they cite, every note including the trash (standing rules are `personal` notes, so they arrive here) with its targeting (`steps`, `applies_to`, `active_from`) and load stats (`load_count`, `last_loaded_on`; the snapshot cache fingerprint includes `note_loads`, so a new load alone makes the note a changed row), active corrections, the newest harvest document, contacts (removed ones left out) and topics.
- **Schema version:** `DB_VERSION` is 6. The v6 upgrade deletes the `entities` and `entityAppearances` stores (the entities feature was removed). The v4 upgrade drops the `rules` store (standing rules became notes) and deletes any queued or failed `rule.*` intent, which no longer has an endpoint and would otherwise jam the drain.
- **Exclusions are enforced in the endpoint, not in a consumer:** no `raw_items.raw_content`, nothing from `chat_messages`, `skill_executions` or `push_subscriptions`, and `step_errors` only as the `ingestFailures` digest (source plus one fixed word).
- **Rendered on the server:** the snapshot ships sanitised HTML, so `renderMarkdown()` stays out of the client bundle.
- **Transfer:** a `304`, a delta against the client's ETag, or everything (`snapshotCache.ts`). The table fingerprint is reused (and its in-flight query shared) for 5 s (`FINGERPRINT_TTL_MS`; a failed query is not cached), so a change reaches the mirror at most 5 s later. A build the client has not seen replaces the mirror instead of merging into it.

## Tiers

**Every page is in exactly one tier**, declared in `dashboard/src/lib/offline/tiers.ts` (`MIRRORED_ROUTES`, `STATIC_OFFLINE_ROUTES`, `isMirroredPath`) and `dashboard/src/lib/offline/onlineOnly.ts` (`ONLINE_ONLY`, `onlineOnlyFor`, `needsConnection`), not in the nav registry, so the service worker never pulls `routes.ts`:

- `MIRRORED_ROUTES`: client-rendered with `ssr = false`, reading through `$lib/offline/repo.ts`.
- `STATIC_OFFLINE_ROUTES`: prerendered and precached (`/privacy`, `/terms`).
- `ONLINE_ONLY`: offline, renders `OfflineNotice` with its one-line reason and comes back by itself when the server answers. For live state where a copy would be a lie: approvals, the question queue, runs, sources, triage, the chat. Also the public homepage `/home`, where the worker is not even registered (`app.html`); its crawler and preview files (`og.png`, `llms.txt`, `robots.txt`) are excluded from the precache (`NOT_FOR_THE_APP` in `src/sw/cache.ts`).

`dashboard/scripts/check-offline.ts` fails the build on a page in no tier or two, and on a mirrored page that has a server load for its read, is not `ssr = false`, or awaits the network.

## Reads

**No load waits on the network.**

- A mirrored load answers from IndexedDB and starts a throttled, single-flight background `sync()`.
- When a sync changes a store, `invalidate("mirror:<store>")` re-runs exactly the loads that declared it (`deps.ts`). An empty mirror renders `FirstSync` in the page's place.
- Filters live in components over the loaded rows, never in a load, so typing re-renders instead of re-loading.
- The header logo (`SyncLogo`) is the sync control and opens the non-modal sync sheet (`SyncSheet`): status, last sync time, queued and failed cards, "Sync now", and "Clear offline data" behind an inline confirm. Logo colors: green synced, breathing green syncing, grey pulse checking, amber queued, red failed or offline. Pages do not repeat the sync age.
- **The PIN lock works offline.** The lock is opt-in (off by default). Mirrored pages render from IndexedDB without a server round trip, so the app lock (`dashboard/src/lib/appLock.svelte.ts`) is a client-side overlay that cannot wait for the server: it asks `/api/auth/pin/unlock` through `net()` and, when that fails with a `NetError`, compares the PIN against a salted PBKDF2 verifier kept in `localStorage` (written on every online success while the lock is on, never while it is off; with none stored, an offline unlock says it needs the connection once). A wrong PIN the server rejected is never retried locally. Offline attempts are capped at 5 wrong PINs (counted in `localStorage` `pidra:app-lock-failures`, reset by a right PIN or logout): the 5th deletes the verifier and `handleUnlockFailure` (`appLockFailure.ts`) clears the offline mirror, so the app stays locked, without its offline copy, until it reaches the server. The app stays mounted but `inert` and invisible under the overlay, so a chat turn or the player survives the lock; the switch that turns the lock on or off sits on `/setup`, which is online-only, so flipping it needs a connection even though the lock itself works offline; security trade-offs in `docs/security.md`.

## Writes

**One writer each way.** A page reads through `repo` and writes through `outbox` (`note.*`, `rate`, `report.read`; `intents.ts`), never into the mirror directly.

- An intent is stored in the outbox first, then applied to the mirror optimistically (a snapshot pull landing in between re-asserts queued intents, so the write cannot be undone), and flushed in order to `/api/notes/*`, `/api/feedback` and `/api/notifications/report-read/[date]`, which call the same helpers as the live paths (`src/notes/store.ts`, `rateExtraction()`). A read stamp and a rating patch the mirror's report row with `db.update`, one transaction per row, so two intents on the same report cannot overwrite each other.
- Replays are idempotent: a client-generated note id with `ON CONFLICT DO NOTHING`, a rating that replaces the previous one, a read stamp that keeps the earliest time (the mirror is stamped once, so the Read chip celebrates only on the transition to read).
- A transport failure retries; a 4xx moves the intent to `failed`, shown on the row it belongs to (`FailedWrite`).
- A queued note edit whose row moved on the server still lands and is flagged, since `note_revisions` keeps both versions.
- **Never queued:** corrections and contact edits, topic curation, quick actions, Context Builder runs, deep dives, revision reverts, skill approvals, the chat and listening to a briefing (the report page's Play button is disabled offline; audio is fetched on demand, never mirrored, and the player downloads each chapter through `net()` with its own 120 s budget). Once the app knows it is offline they are disabled with the reason; a tap before that is answered "Not sent" with what was typed kept.

## Account-scoped profiles (staged, fixture only)

The groundwork for several accounts on one device lives beside the single-owner mirror and never touches it: the profile stores (`dashboard/src/lib/offline/profile-*.ts`) are keyed per account, and the single-owner IndexedDB mirror and outbox are not read or migrated.

- A data-free shell asks `GET /api/offline/profile` for a lease from the HttpOnly cookie and pins that account and device generation for the tab. A verified account switch, logout or recognized expiry closes the view and wipes the content mirror atomically; a stale tab cannot apply its result to the next profile.
- Queued and failed note drafts are parked by their original account and replay only under that same verified profile; the server rechecks the account before dispatch. A disconnected device cannot learn of a remote revocation, and the store is no protection against someone with browser storage access.
- Active only under `VITE_PIDRA_LOCAL_PROFILE=1` on a loopback origin with a disposable database. Proof: `bun run test:offline-profiles` in `dashboard/` (`dashboard/scripts/blackhole/account-profiles.ts`) and the `PIDRA_PROFILE_PAGES_BROWSER=1` run in `scripts/migrations/README.md`.
- Before activation, the page and service worker must share one profile-generation guard, remote intent routes must be fenced, and a pre-cutover queue may move only after positively identifying the legacy owner.

## Network layer

**Client code never calls `fetch` directly.** `$lib/offline/net.ts` is the one caller (`check-offline.ts` fails on a bare `fetch(` in client code) and owns the budgets, in its `BUDGET` constant:

| Budget | Value |
|---|---|
| Probe (`/api/health`) | 3 s |
| Interactive tap | 15 s |
| Page data (`__data.json`) | 30 s |
| Sync | 60 s |

Budgets include reading the body.

- A request still waiting after 500 ms starts one shared probe. If the probe fails the app is offline and every request in flight is aborted at once; if it answers, the request keeps its budget. Known offline fails in the same frame.
- A response without the `x-pidra` stamp that `hooks.server.ts` puts on every response (nginx's 403, a captive portal) counts as not reaching pronix.
- `guardKitFetch()` in `hooks.client.ts` routes SvelteKit's own `__data.json` and form-action requests through `net.ts` and bounds its `version.json` check.
- `navigator.onLine` is only ever used as a certain negative. Polling goes through `poll.ts`, which never overlaps and pauses while hidden or offline.

## Service worker

`dashboard/src/service-worker.ts` is a thin entry; the code is in `dashboard/src/sw/` (`shared.ts`, `cache.ts`, `sync.ts`, `push.ts`), built by SvelteKit through `$app/manifest`. `check-offline.ts` exempts `sw/` from the bare-`fetch` rule like the entry:

- Precaches every build file per version and keeps the previous build's cache one generation longer (`GENERATIONS_KEPT`). A new version waits, and the navbar offers "Reload" rather than taking over mid-read. The reload the app starts itself (`AppUpdate.apply`) calls `appLock.keepUnlockedForReload()` first, so the PIN lock does not ask a second time.
- Mirrored paths get the shell (the route-agnostic HTML of any mirrored route, marked `x-pidra-shell`) cache-first, online or not. Other navigations race the network against 3 s (`NAV_BUDGET_MS`), then boot the shell, whose load fails into `OfflineNotice`.
- Every request the worker makes is aborted at its budget. It never touches `/api/**` or `__data.json`.
- It syncs as well: on the push (so the 06:30 briefing is in the mirror before it is opened), on Background Sync (`pidra-outbox`) when a write is still queued, and on periodic sync (`pidra-mirror`) where the browser grants one. It runs the pages' own `intents.ts` and `snapshot.ts` under two Web Locks, so a page and the worker never send one intent twice. iOS has neither Background Sync nor periodic sync: there the push and the app's own start do the syncing.
- It renders the notification buttons the server sends (`actions: [{action,title,url}]` in the payload, chosen by `pickBriefingActions` in `src/push.ts`; entries whose url does not start with `/` are dropped) and opens the tapped button's url from notification data, so a new button needs no worker change. A tap on a `?play=` url navigates an already-open window so the page sees the param. Failure and questions pushes carry no buttons; Android shows two, iOS none.
- `/service-worker.js` must be served `Cache-Control: no-cache` (nginx; see `docs/operations.md`).

## The proof: `dashboard/scripts/blackhole/`

`bun run test:offline` in `dashboard/`, also the last (slowest) step of `bun run check` (about 65-70 s; skipped by `--quick`). Needs Chrome on `PATH` or in `PIDRA_CHROME`. It builds, runs the production server with no database behind it, and drives Chrome at 390x844 through a proxy (`proxy.ts`) per failure mode: blackhole, gated (nginx's 403), refused, and DevTools offline. A synthetic snapshot (`fixture.ts`) means nothing in the suite touches real data. Each lane's context (`lane.ts`, `layout.ts`, `race.ts`, `params.ts`) sets no app-lock state: the lock is off by default, so its overlay never covers a page and the suite tests the offline layer, not the PIN lock. `--only <mode|layout|race|params>` runs one lane. `--route <id>` (e.g. `--no-build --only blackhole --route /notes`) runs only that page's own steps in each selected lane and skips the budget and flush checks that need every page, so one page takes seconds instead of the full run. `race.ts` (also standalone: `bun run scripts/blackhole/race.ts`, about 7 s) forces the filter-URL race: it holds a readwrite transaction on the IndexedDB `meta` store for 800 ms so the reload after a write outlasts the 250 ms URL debounce, restores a trashed note right after opening the trash (tapped, and clicked at once), and asserts the note leaves the trash view with `view=deleted` still in the URL. `params.ts` (under 1 s) opens `/<date>?play=1` and asserts the parameter is dropped with the page still answering, which catches an effect re-running forever on `replaceState` (`takeSearchParam`, `docs/dashboard.md`).

**Offline lanes**, for every page in `lib/routes.ts`:
- a designed state within 4 s after a tap made while the app still believes it is online, after a cold start, and after each primary control;
- no request outlives its budget;
- the queue survives a reopen;
- each queued write lands exactly once and in order after reconnecting.

Every offline lane also fails when a page violates the content security policy, report-only or enforced (read from the console, `lane.ts`).

A new page needs its path and expected text in `helpers.ts`; a new control needs an entry in `CONTROLS` (and a queued write in `EXPECTED_WRITES`) in `steps.ts`. `EXPECTED_WRITES` includes the `report.read` receipts of today's and yesterday's report: the proxy recognises the endpoint through the `WRITE` regex exported from `proxy.ts` (`verify.ts` imports it), and the first-launch step scrolls to the end of today's report online and waits for its receipt.

**Module layout:** `run.ts` is only the runner. `helpers.ts` holds paths, expected text, timing rules and page helpers (including `tap(locator, deadline, opts)`, the one way to click within a lane's deadline); `steps.ts` the per-route `CONTROLS` and `EXPECTED_WRITES`; `links.ts` `checkInternalLinks`; `verify.ts` `checkBudgets` and `checkDelivered`; `lane.ts` the lane table and `runLane`; `server.ts` the build, `startServer` and `chromePath`.

**Layout lane** (`layout.ts`), online at 1024, 1280, 1366 and 1920 px against `LAYOUT_SNAPSHOT` (several rows per table, a report with every urgency, section and domain, a five-section context document). For every mirrored page it asserts from the DOM:
- no error boundary and no horizontal scroll from the page or `<main>`;
- header on one row with an untruncated title;
- `<main>` exactly as wide as its `--container-<size>` cap, and centred;
- content spanning at least 90% of the frame;
- on `/[date]`, the article beside the rail from `xl` up.

**What it cannot cover:**
- An iOS PWA's lifecycle or a real VPN: the phone stays the final check.
- Page logic that needs a large fixture: `ONLINE_ONLY` pages render `OfflineNotice` with no database behind them, and the offline lanes use a small snapshot, so something like `/topics`' lazy-reveal cap is out of reach. `dashboard/tests/` (`bun test --conditions=browser`, jsdom via happy-dom, part of `check` and `check:quick`) covers it by rendering a `+page.svelte` directly against a large fixture.
- Single branches of the offline core: the same `dashboard/tests/` directory holds unit tests (`offline-*.test.ts`) for `db.ts` (reconcile, `update`/`move`, `withLock`, the upgrade that drops the retired stores and queued `rule.*` writes), `intents.ts` (optimistic apply, `drain` ordering, 4xx to failed, 5xx retried, conflicts, supersede while in flight), `outbox.ts`, and `snapshot.ts`/`sync.ts` (ETag, 304, delta, throttle, single-flight, flush before pull). They run on `fake-indexeddb` with `$app/env` (`browser` false, so `net()` goes straight to `fetch`) and `$app/navigation` stubbed in `tests/setup.ts`, and complement the blackhole lanes, which prove the same code end to end.
