# Operations

## Deployment

**`bun run deploy` is how pronix gets new code. Never assemble the steps by hand.** A deploy builds the dashboard and the server bundles on the workstation and rsyncs the result: the server holds no git checkout, no source tree, no `node_modules` and no toolchain beyond Bun. Order: local preflight, check, builds, hand state to `pidra`, sync, restart, verify. Doing it manually is how the dashboard ends up a version behind its source with nothing looking broken. `scripts/deploy.ts` also verifies more than systemd does: it follows `/` past its redirect and requests `/context-builder`, because a broken page still leaves a unit reporting `active`.

Flags:

- `--dry-run`: print every step without touching the server
- `--skip-check`: skip `bun run check` entirely
- `--quick-check`: run `bun run check --quick` instead of the full check (an explicit trade of coverage for speed, never the default)
- `--force`: deploy past an uncommitted working tree. rsync sends the tree, not a commit, so the uncommitted edits DO reach the server, while `.deployed-rev` names a commit that does not match them
- `--host <alias>`: target something other than `ros`

It refuses rather than improvises: an uncommitted tree (unless `--force`), a server without `/var/www/pidra/.env` (the marker that the root is provisioned), or a failing check in either the root or `dashboard/`. There are no origin ahead/behind checks and nothing is pushed: a deploy publishes nothing to GitHub.

**What is carried.** After the check, `bun run build` runs in `dashboard/` and `bun run build:server` at the root, both locally. rsync (`-rlptz --delete`, no `-o`/`-g`, so files stay root-owned and read-only to `pidra`) is then called twice: once for the bundles in `build/server/`, which land flat in the app root `/var/www/pidra` (`bridge.js`, `job.js`, `keep-auth.js` and their `.js.map` files, next to `.env` and `dashboard/`), and once for `dashboard/build/` into `/var/www/pidra/dashboard/`, so the dashboard unit runs `dashboard/index.js` and `--delete` clears everything else in that directory. The bundle sync carries a filter admitting only top-level `*.js` and `*.js.map` (and `--exclude=*` for the rest), so its `--delete` cannot touch `.env`, `.deployed-rev`, `dashboard/` or anything else in the root. Nothing else is sent: no `package.json`, `bun.lock`, `tsconfig.json`, `src/` or `skills/`, and there is no install step. The deploy writes the commit hash to `/var/www/pidra/.deployed-rev`; the verify step reads it back and reports a mismatch. The old `.git`, `docs/` and `tests/` directories on pronix are stale leftovers from the git-pull deploy and can be removed once by hand.

**Long-term context check.** The last verify step checks the briefing's long-term context in Postgres from the workstation; no check script runs on the server. It connects directly through `DATABASE_URL` to `192.168.10.85:5432` with WireGuard enabled and reads only `context_builder_runs.document` of the last 5 completed runs. The newest one whose `fullContext` has `# 1.` to `# 5.` sections wins (mirroring `loadLongTermContext`, so an update patch above it is fine); no such run fails the deploy.

**Server bundles.** `scripts/build-server.ts` (`bun run build:server`) bundles `src/server/index.ts`, `src/job.ts` and `context-builder/scripts/keep-auth.ts` with `Bun.build` into the gitignored `build/server/bridge.js`, `job.js` and `keep-auth.js` (the last is run by hand on pronix; target bun, linked sourcemaps). `build/server/` exists only locally: the deploy flattens it into the app root, as it does `dashboard/build/` into `dashboard/`, because the owner does not want a `build` directory on the server. All dependencies are bundled (no `packages: external`), so every package in the root and `dashboard/` `package.json` is a devDependency: they are build-time inputs. The bundles must sit directly in the app root once deployed: the build defines `process.env.PIDRA_BUNDLE`, which makes `PROJECT_ROOT` in `src/config/data-dir.ts` the bundle's own directory (from source it is two levels up from `src/config/`); `DATA_DIR` and the Keep token path (`context-builder/sources/keep.ts`, `keep-auth.ts`) resolve against it. `import.meta.main` compiles to false in non-entry modules, so the guards in `pipeline/run.ts` and `context-builder/run.ts` stay inert in a bundle.

**The jsdom patch.** `isomorphic-dompurify` pulls in jsdom, which reads `default-stylesheet.css` with `readFileSync` at import and `require.resolve`s a sync-XHR worker; neither works in a bundle. The `bundle-jsdom` plugin in `dashboard/vite.config.ts` inlines the stylesheet and stubs the worker path, and throws if a jsdom upgrade stops matching its patterns. The sanitiser and DOMPurify's DOM implementation are unchanged; this is why the dashboard build is ~29 MB rather than ~6 MB.

**One Bun workspace.** The root `package.json` declares `"workspaces": ["dashboard"]`, so there is one `bun.lock` (at the root, none in `dashboard/`) and one `bun install`, run on the workstation only. The dashboard runs stable `@sveltejs/kit` 3.0.0 with `@sveltejs/adapter-bun` 1.0.0 (caret ranges). The adapter requires Bun 1.4 or newer, matching the deployment runtime. TypeScript is split on purpose: the dashboard stays on ^6 because `svelte-kit sync` crashes under TS 7 (no `ts.sys`), while the root is on ^7.

**Not carried by a deploy:**

- **`.env`**, on either machine. Both files hold the same keys with different values (the server reaches Postgres over its Unix socket, the workstation directly with WireGuard enabled), so a copy in either direction breaks the other. The same goes for the Context Builder's `.checkpoint.json` and `errors.json` (under `DATA_DIR/context-builder`): the server runs its own monthly harvest and those are its live state. A new key means editing both `.env` files by hand.
- **The nginx headers.** `/service-worker.js` must be served with `Cache-Control: no-cache`, or a proxy-cached worker pins every installed phone to an old build. The rule is in `hosts/pronix/nginx.nix`; like the units, a change is a `nixos-rebuild` on pronix.
- **The systemd units.** They live in `hosts/pronix/pidra.nix` in the nixos flake, so a change to a unit, a timer or the firewall needs `nixos-rebuild` **on pronix**. A deploy that should have been a rebuild fails silently: the code lands and the unit keeps its old definition. The units run `bun run bridge.js`, `bun run job.js <job>` (both from `/var/www/pidra`) and, for the dashboard, `index.js` with `WorkingDirectory` `/var/www/pidra/dashboard`.

**Cutover from the source-tree deploy (one time).** The unit paths changed, so run `nixos-rebuild` on pronix first (the units fail until the files exist, and `Restart=on-failure` keeps retrying), then `bun run deploy`. Deploying first leaves the old dashboard unit pointing at `dashboard/build/index.js`, which `--delete` removes. After the first successful deploy, any old `/var/www/pidra/build/server` (from the interim layout that kept the bundles in `build/server/`) must be removed by hand, since nothing reads it and the deploy never touches it. The old root `node_modules`, `package.json`, `bun.lock`, `tsconfig.json`, `src/`, `skills/` and `context-builder/` (including the old `scripts/*.py` and the `.venv`) are stale and can be removed by hand, as can the `pkgs.python3` declaration in `pidra.nix`, which only the Keep venv needed.

**The units run as the `pidra` user, but the deploy logs in as root, so file ownership is the deploy's job.** The rsync and `keep-auth.js` (run by hand) both write as root.

**`DATA_DIR` is the one root for runtime state.** The Context Builder's output, `.checkpoint.json`, `errors.json`, the dashboard's `.dashboard-run.log` and `.keep-token.json` all live under `DATA_DIR/context-builder` (`output/` for the archival harvest files, which nothing reads). Locally `DATA_DIR` defaults to `./data` (gitignored); relative values resolve against the app root (`PROJECT_ROOT`: the repo locally, `/var/www/pidra` on pronix) so the bridge, the jobs and the dashboard agree (`src/config/data-dir.ts`; the dashboard reads it through `dashboard/src/env.ts`, `sources/keep.ts` and `keep-auth.ts` resolve it the same way). On pronix the unit sets `DATA_DIR=/var/lib/pidra`, like the other pronix services, and has no `ReadWritePaths` allowlist, so the code directory needs no writes on the server. `CONTEXT_BUILDER_OUTPUT_DIR` still overrides the archival output directory alone, for the Context Builder only: the dashboard's env schema no longer has it.

The deploy's "Handing the Context Builder's state to pidra" step (after the local build, before sync, install and restart) creates `/var/lib/pidra` and `context-builder/` there owned by `pidra`, creates `.checkpoint.json`, `errors.json` and `.dashboard-run.log` empty if missing and chowns them, and chowns plus chmod 0600 `.keep-token.json` if present. The deploy syncs no gitignored file: the harvest lives in Postgres (`context_builder_runs.document`), so the workstation's `data/context-builder/output/` files are not sent, and any already in `/var/lib/pidra/context-builder/output/` on pronix are unused and can be deleted by hand. The server-side units need no `ExecStartPre` or other ownership fix-up (one was tried and removed). A new Context Builder state file needs an entry in the deploy step. After re-running `keep-auth.js` on pronix, run `bun run deploy` so the new token reaches `pidra`.

## The check

`bun run check` runs the root checks (`tsc`, `check-skill-writes.ts`, `check-route-surfaces.ts`, `check-tenant-scope.ts` as the `tenant-scope` step (see `docs/security.md`), `check-openai-rules.ts` as the `openai-rules` step, `check-file-size.ts` as the `file-size` step, the root tests as the `unit tests` step, and the `tests-db/` suite as the `db tests` step) and the dashboard's check concurrently. Both `scripts/check.ts` and `dashboard/scripts/check.ts` share one runner, `scripts/lib/check-runner.ts` (buffering, `--quick`/`--verbose` parsing, warning detection).

The `openai-rules` step is a static guard for the OpenAI API rules in `CLAUDE.md`. It fails when anything outside `src/ai/openai.ts` constructs an OpenAI client, imports the `openai` package at runtime or calls the Responses, Chat or audio endpoints directly; when OpenAI's hosted `web_search` tool appears anywhere; when `openai.ts` sends `temperature`, `max_tokens` or `max_completion_tokens`; or when `store: false` or `service_tier: "flex"` disappears from `openai.ts`.

Root tests that mock `src/db` use `dbModule` from `tests/fixtures/db.ts`: Bun fixes a module's export names at its first `mock.module`, so every mock of `src/db` must offer all its exports.

The `db tests` step (`bun run test:db`, `scripts/check-db-tests.ts`) runs `tests-db/**/*.test.ts` against a throwaway local Postgres, because the stores' behavior is mostly SQL and mocks prove little. Each file gets its own `bun test` process, run in parallel: `src/db` reads `DATABASE_URL` once at import, so a shared process would keep every later file on the first file's (already dropped) database, and `mock.module` overrides would leak between files. Success prints one line (`db tests: N pass, 0 fail across M files`); a failing file's full output is printed. A file still running after 60 s (`FILE_TIMEOUT_MS`) is killed and reported: its output ends with `(killed: <file> had not finished after 60 s)`, so a hung test fails the step instead of wedging `bun run check`. `bun run test:db <path>.test.ts` runs a single file, and other arguments (such as a `-t` filter) go to `bun test`. `scripts/lib/test-postgres.ts` starts an instance (`initdb --no-sync`, `pg_ctl`, `fsync=off`) on a random loopback port with a short socket dir, loads the schema from `drizzle-kit export` into a template database `tpl` (then applies `src/db/search-columns.sql`, the generated search columns that are in no schema file; see `docs/schema-notes.md`), and sweeps stale dirs of killed runs. It needs Postgres binaries: `initdb`/`pg_ctl` on PATH, or nix (`nix build nixpkgs#postgresql_17`); with neither it fails loudly. The runner sets `PIDRA_TEST_DATABASE_URL` and a local `DATABASE_URL` safety net so the production URL in `.env` is never reachable, and tears the instance down on exit, SIGINT and SIGTERM (on a signal it first SIGKILLs the per-file `bun test` children, then stops Postgres). The instance runs with `max_connections=400` because a Bun SQL pool opens up to 10 connections eagerly and each file holds 3 pools; the fixture caps its own pools at 1 (admin) and 2. A test file calls `useTestDatabase()` (`tests-db/fixtures/database.ts`), which clones a `t_<random>` database from `tpl`, points `DATABASE_URL` at it before `src/db` is imported and drops it in `afterAll`. `assertThrowawayUrl` is a hard rule: loopback or socket only, and a database name `t_*`, `*_test`, `tpl` or `postgres`. A Bun SQL query is a lazy thenable, so `expect(query).rejects` hangs: await it inside an async function.

`tests-db/` also covers the bridge and the dashboard server routes (login, the `hooks.server.ts` gate, the JSON endpoints, the offline snapshot, the page form actions). Dashboard modules are imported straight into `bun test` with `$app/env` and `$app/env/private` stubbed by `tests-db/fixtures/dashboard.ts`: call `setPrivateEnv()` after `useTestDatabase()`, and use the fixture's `RequestEvent` and cookie jar. Bridge calls from the dashboard go through a stubbed `fetch`. The Hono bridge routes are driven with `server.fetch` (`tests-db/fixtures/bridge.ts`), with the model turn, pipeline run, TTS and skill gate stubbed.

The `file-size` step fails a tracked `.ts` file over 350 lines or a `.svelte` file over 250. The `EXCEPTIONS` table in `scripts/check-file-size.ts` gives a justified file its own ceiling at its current size (the blackhole `fixture.ts`, `src/notes/store.ts`, `runTrace.ts`, and the `[date]` and `runs/[id]` pages); it also fails when an excepted file no longer exists. Lower or delete an entry when the file shrinks, and prefer splitting a file to adding one. The dashboard side ends with the offline blackhole suite, which dominates wall time (~65-70 s against well under 4 s for everything else).

Output is kept short to save tokens: each step is buffered and a passing one prints a single `ok <step> (<secs>s): <last output line>`. A failing step prints its full stdout/stderr under `=== <step> failed ===`, and a passing step that reports warnings (a nonzero count or a `Warn:` line) still prints its full output under `--- <step> warnings ---`, so warnings are never silenced. The run ends with `dashboard: all steps pass` and `check: root and dashboard both pass.`. `bun run check --verbose` (`-v`, forwarded to the dashboard check, combinable with `--quick`) disables buffering so every step streams its full output live.

`bun run check --quick` (`-q`, or `bun run check:quick` in either `package.json`) skips only that suite; the root `unit tests` step (`bun test ./tests`, ~0.4 s) and the `db tests` step (~2.5 s) still run. The root `test` script is the same `bun test ./tests` - a bare `bun test` also discovers `dashboard/tests`, which need `--conditions=browser` and fail without it. Use it while iterating on a change that cannot touch routing, offline behavior or rendering. The `commit` skill and a plain `bun run deploy` both require the full run.

## DB access and schema changes

Workstation database access always uses WireGuard enabled, retaining the LAN endpoint `192.168.10.85:5432` in `DATABASE_URL`. Connect directly as the password-authenticated development role `ileies`, which acts as `pidra` inside this database; the local `.env` holds the connection URL and the existing credential is also in `~/.pgpass`. SSH tunnels are no longer used or opened by deploy. On pronix, the PIDRA services use `DATABASE_URL=postgres:///pidra` with `PGHOST=/run/postgresql`, authenticating over the Unix socket by peer as the `pidra` OS user.

Every change before the tenancy groundwork is already applied to the single owner database and has no migration file. The Drizzle schema under `src/db/schema/` is the source of truth. `drizzle-kit migrate` hangs in this environment, so **apply schema changes raw** with a temporary Bun script using `new SQL(DATABASE_URL)`, then delete the script. The ORM uses RQB v2: `src/db/relations.ts` exports a single `defineRelations(schema, ...)` result that `drizzle()` takes as `relations`.

**Tenancy migrations are applied to production (2026-12-03).** `migrations/0001` to `0013` are hand-written SQL (expand, backfill, enforce, RLS, session lookup, per-account search indexes, jobs and invitation digests). The owner-only activation (the "owner bridge", runbook below) applied them; it is the only supported way to apply them, and nothing else may touch the live database. Migration 0006 needs PostgreSQL 15 or newer (`btree_gin` on `uuid`). 0005 needs a superuser and two isolated roles and is tenant-only: 0006 to 0013 do not depend on it, so the owner cutover skips it (`--skip=5`). Skipped migrations are recorded in `schema_migration_skips`, so the `schema_migrations` ledger has a deliberate gap at 5.

**Apply a schema change before deploying code that reads it.** Code that reads a new table or column fails at run time, not at build time, so a deploy cannot catch the gap. `src/db/schema/` declares the post-migration shape (`users`, a `user_id` on every account table, composite keys such as `daily_reports` unique on `(user_id, report_date)`); the cutover is applied, so deploying master is allowed, but a future schema change must still reach the database before the code that reads it.

### Cutover runbook (single owner)

Design: `scripts/migrations/cutover.ts` backfills every row to the sole verified owner user, then applies migrations 0001-0013 minus 0005 in ONE transaction (a failed run leaves the database untouched). Every legacy table gets `user_id NOT NULL DEFAULT nullif(current_setting('app.user_id', true),'')::uuid`, and `ALTER ROLE pidra, ileies SET app.user_id = <owner>` pins each legacy connection to the owner under `FORCE` RLS, so legacy code keeps working unconverted. The bridge is temporary and removable (`removeOwnerBridge`): the 352 unconverted accesses (`docs/todo/now.md`) must be converted before a second account exists. Tooling: `scripts/migrations/{cutover,owner-bridge,prod-copy-rehearsal,prod-like,prod-normalize}.ts`, package scripts `db:cutover`, `db:rehearse-prod-copy` and `test:db:bridge`.

Production's 0004 deviates from the test fixture, and `prod-normalize.ts` handles it by structure: a hand-applied unique index `notes_source_key_idx` (dropped only with `--drop-notes-source-key-index`), about 15 differently named constraints (renamed) and one duplicate foreign key on `context_builder_indexed_items` (dropped).

Runbook, in a maintenance window (never around the 06:30 Europe/Berlin pipeline run):

1. Verify WireGuard.
2. Read-only duplicate checks: `email_accounts (host, account_user)`, `prompt_versions (section, version)` and exactly one active per section, `notes.source_key`, and no two `running` `pipeline_runs` for one day.
3. Take a fresh `pg_dump --format=custom` backup and test the restore.
4. Stop the pidra services and timers on pronix: `pidra-bridge`, `pidra-dashboard` and the `pidra-*.timer` units.
5. As a superuser (on pronix: `sudo -u postgres psql`), once, PostgreSQL 15+: `GRANT SET ON PARAMETER app.user_id TO pidra, ileies;`. The cutover preflight checks it and prints the statement.
6. Dry run, then apply: `CUTOVER_DATABASE_URL=... bun --no-env-file scripts/migrations/cutover.ts --expect-db pidra --owner-email <email> --bridge-roles pidra,ileies --skip=5 --drop-notes-source-key-index --dry-run`, then the same with `--apply`. The owner email is never committed.
7. `bun run deploy`, start the units, verify. `bun run deploy` restarts only `pidra-bridge` and `pidra-dashboard`, so start the `pidra-*.timer` units by hand after a maintenance stop.

Applied 2026-12-03: the rehearsal on the restored dump passed first, read-only duplicate checks found none, the `GRANT` was run over `ssh ros` with `sudo -u postgres psql` (the remote login shell is fish, so pipe a script to `bash -s`), and `--apply` with `--skip=5 --drop-notes-source-key-index --bridge-roles pidra,ileies --expect-session-user ileies` committed in 2.1 s. All 39 tables kept their counts; 15 constraints were renamed, 1 duplicate foreign key and `notes_source_key_idx` were dropped. The feedback job ran once afterwards as a legacy write smoke test and succeeded. The pre-cutover backup is `/home/ileies/backups/pidra/pidra-prod-precutover-20261203-184808.dump` (110 MB, kept outside the repo).

Rollback is restoring the pre-cutover dump. Aftermath:

- **Restart everything.** All services and connection pools must restart after the role defaults are set. The workstation login `ileies` (acts as `pidra` through a role-level `role=pidra` setting) needs the `app.user_id` setting too: `scripts/deploy.ts` opens its own SQL connection, and a connection without it reads zero rows.
- **Backups:** plain `pg_dump` as `pidra` fails under RLS; any backup of the live database needs `pg_dump --enable-row-security`.
- **Rehearsal:** `bun run db:rehearse-prod-copy --dump <file>` restores a production dump and runs the whole cutover on it. The run on the real production dump (109 MB) passed: all 39 tables had identical counts and row hashes, apply took 2.2 s, both logins were pinned to the owner, and a cleared scope read 0 rows.
- **Bridge-layout tests:** `PIDRA_TEST_LAYOUT=owner-bridge bun run test:db` (`bun run test:db:bridge`) builds the production-like layout. Every legacy-code test passes; the remaining 45 failures are tenant-mode tests that need the fixture `test` login or old-key assertions and cannot run in that layout by design.
- **Legacy code under the migrated keys:** legacy upserts target the migrated keys (`daily_reports` on `(user_id, report_date)`, note ids per 0012). The `pipeline_runs_one_running` rule applies to legacy code too: a concurrent same-day `runPipeline` now throws, and `running` runs older than `BLOCKING_RUN_HOURS = 3` are swept.

**Destructive changes run the other way: deploy the code first, then drop.** Even when no code reads a column any more, Drizzle's `db.select().from(table)` and `.returning()` list every schema column by name, so the code already running on pronix still selects it and its queries fail as soon as the column is gone.

## Cron schedule (all `Europe/Berlin`)

| Job | Schedule |
|---|---|
| `pipeline` | daily 06:30 (the timer is what schedules it; implicit feedback takes the run's start from the earliest `pipeline_runs.started_at` for the run date, falling back to midnight UTC) |
| `feedback` (implicit feedback) | daily 22:00 |
| `prune` (trashed-note purge) | Sunday 02:00 |
| `source-scoring` | Sunday 23:00 |
| `meta-run` (analytics and prompt diff) | Sunday 23:30 |
| `context-builder` (update run) | 1st of the month, 03:00 |

Each is a `pidra-<job>` systemd timer on pronix, defined in `hosts/pronix/pidra.nix`, running `bun run job.js <job>` from `/var/www/pidra` (`src/job.ts` locally). A timer is `Persistent`, so a run missed while the box was off happens on boot. Adding a scheduled job means one entry in `JOBS` (`src/job.ts`), one in `jobs` (`pidra.nix`) and a row here and in `README.md`.

## Concurrency

- **Phase 2 (extraction):** `CONCURRENCY = 4` workers in `phase2-extract.ts`. It is an API concurrency limit: raising it trades rate-limit risk against wall-clock, not VRAM.
- **Phase 3 (context assembly and web search):** runs in parallel with Phase 2.
- **News desks:** every enabled desk in parallel, started before Phase 1 and awaited before Phase 3, so their half a minute to five minutes on the flex tier overlaps the ingest. The editor runs alongside Section 1 in Phase 5; if it fails, `renderNewsFallback` writes the section from the stories directly. Tune without a pipeline run: `bun run scripts/news-dry-run.ts [--editor]` (real calls, nothing stored).
- **Quick actions:** one call, run alongside Section 1 once Phase 3 is done. A failure costs the buttons and nothing else; its attempts go to `step_errors` under `phase5-actions`.
- **Question gate (Phase 4):** nothing waits on it. It first runs question discovery (one call, tolerant step `phase4-discover`), then reconciles this run's candidates into the queue in one call alongside Section 1, leaves them open on `/questions`, and hands Section 2 `recentAnswers()` (item answers of the last `ANSWER_DAYS = 7` days). Answers given later are used from the next run on, and are also acted on at once: `POST /api/questions/:id/answer` starts `processAnswer` without awaiting it, since the tool-calling turn can take a minute. A bridge that dies mid-turn leaves `answer_status = 'running'`, and `/questions/closed` offers "Run again" (the `reprocess` op, refused with 409 once the answer is `done` or while it is `running` and `updated_at` is within 15 minutes; older `running` rows stay reprocessable, since reprocess is the recovery path for a dead bridge). `POST /api/pipeline/run` likewise returns 409 while a `pipeline_runs` row is `running` (rows older than 3 hours count as stale), so a double click cannot double the spend. `daily_reports.question_gate_fired` means "this run's candidates landed on at least one open question".

## Spoken report

The report page's Play button speaks a chapter on its first request and caches it in `report_audio` (table already applied). Optional env: `OPENAI_MODEL_TTS` (default `gpt-4o-mini-tts`) and `OPENAI_TTS_VOICE` (default `cedar`). Changing the model or voice speaks the day again, since the cache key includes `model:voice`. A long chapter's text chunks are spoken 3 at a time (`SPEAK_CONCURRENCY`) to cut first-play latency.

- **Cost**, measured for 2026-10-02: the spoken text is 1,611 tokens, 7,777 characters and about 9 minutes of audio (the raw markdown is 4,405 tokens, mostly refs UUIDs). A fully played report costs about $0.001 in input and $0.13 in audio output (`gpt-4o-mini-tts`, about $0.015 per minute), and each chapter is paid once. The speech endpoint returns no usage, so `src/audio/cost.ts` estimates it (input chars/4.8 tokens at $0.60 per 1M, output $0.015 per minute of MP3) and `store.ts` adds it to `pipeline_runs.audio_cost_usd` of the date's newest run, only for the request that actually inserted the chapter row.
- **Size:** the output is MPEG-2 Layer 3, 128 kbit/s CBR, 24 kHz, about 14 characters of text per second of speech, so about 9.6 MB per fully cached report in Postgres. Rows older than 30 days are deleted whenever a chapter is generated, except the day just spoken. There is no job for it.
- **Failure:** a speech failure after the 429/5xx retry is a 502 to the player; nothing is cached, so the next tap tries again.

## Step timing

Step timing shows where a run spends its time: a news desk, a flex backoff, a synthesis retry. It is read at `/runs/[id]` (see `docs/dashboard.md`).

`src/util/trace.ts` is an `AsyncLocalStorage` span tracer writing `pipeline_run_steps`. `traceRun` opens the root span in `run.ts` and `span(step, fn)` nests under the current one; outside a run both are a plain call, so weekly jobs sharing `withRetry` and the OpenAI client pay nothing. Spans sit in `run.ts`, Phases 1-4 and one per news desk, and every `withRetry` attempt is a span named by its step with its attempt number.

- Model calls (`src/ai/openai.ts`), Brave searches (`src/search/brave.ts`) and flex backoffs report to the current span via `recordUsage` / `recordAiCall` / `recordSearch` / `recordFlexRetry`. Counters are a span's own values and the dashboard sums descendants, so a parent never double-counts.
- Every trace write is swallowed: a failed insert costs a bar, never a briefing.
- Runs before 2026-10-01 have no step data. Those before the question gate stopped waiting also show a `phase4-wait` span of up to 45 minutes (`detail`: `questions`, `unanswered`, `outcome`, `timeoutMinutes`); new runs never write it.

## Jev shadow mode

Two independent shadow tasks, each switched by its own env var (`shadow` turns it on, and `JEV_KEY` must be set or each call records an error row; unset or any other value is off; both are `shadow` in pronix's `.env` since 2026-10-07, first `jev_decisions` rows expected from the next run): `JEV_MODE_NEWS_IMPACT` for `news_impact` and `JEV_MODE_NEWS_NOVELTY` for `news_novelty`. After the news desks' deterministic checks and duplicate marking, `shadowNewsJev(candidates, reported, transport?)` (`src/news/jev-shadow.ts`, in a `news:jev-shadow` span) runs both over each story that passed the checks and was not stored by an earlier run. Rubrics come from the approved-prompt resolver: `jev_news_impact` and `jev_news_novelty` (four ordered levels: nothing new, minor update, material development, entirely new).

- `news_impact` sends only public story fields (headline, summary, context, region, topic, happened_at).
- `news_novelty` sends the same fields plus `prior_headlines`: the newest 20 already-reported desk headlines with dates (`PRIOR_HEADLINE_LIMIT`), taken from the desks' `reported` input. These are reader-delivered public news headlines, never notes or personal context.
- One `jev_decisions` row per story per task. A failure in one task is warned and does not affect the other.

It never throws, needs a traced run id (`currentRunId()` in `src/util/trace.ts`, so dry runs and scripts record nothing), and nothing it produces reaches stories, the gate or the report.

## Synthesis output parsing

Both synthesis calls append a machine-readable `<!--SYSTEM ... -->` JSON block at the end of their output. Phase 6 parses it to drive all memory writes (new topics, contact updates, skill suggestions). Do not add a separate model call for Phase 6 logic. The block is model output, so parsing is defensive: a block that is not a JSON object is treated as absent, list fields that are not lists and entries that are not objects are dropped, and an entry missing its required text (a new topic's headline or domain, a skill suggestion's skill) is skipped. Invalid entries never fail the step or the rest of the block.

## Error handling model

Every pipeline step is wrapped in `withRetry` (`src/pipeline/withRetry.ts`):

- Up to **3 attempts** per step, with a 2 s delay after attempt 1 and 5 s after attempt 2.
- Each failed attempt is recorded as a `StepAttemptError` (`{step, attempt, error, stack, ts}`). When all fail, a `StepError` is thrown carrying the log.
- `run.ts` catches `StepError` and writes the outcome to `pipeline_runs`: `status`, `failed_step`, `step_errors` (JSONB array), `duration_ms`. The dashboard renders it as an error card with each attempt's message and timestamp and an expandable stack trace.

- Steps the run can do without (quick actions, news editor, news repeat judge (fails open on its own), review absorb, question discovery, question reconcile) use `tolerant(step, fn, fallback, errors, message)` from the same file: retries as above, but on exhaustion the attempts are pushed to `step_errors`, `message` is logged and `fallback()` stands in, so the run continues.
- `withRetry`, `withFlexRetry` (`src/ai/openai.ts`) and the Brave request loop (`src/search/brave.ts`) are thin callers of the one generic `retry()` in `src/util/retry.ts`; add no new hand-written retry loops.

`sweepStaleRuns()` (`src/pipeline/stale-runs.ts`) runs at the start of `runPipeline`, before the new run row is inserted: any `pipeline_runs` row still `running` more than `STALE_RUN_HOURS` (6) after `started_at` becomes `failed` with `failed_step` "abandoned", a `step_errors` entry, `completed_at` and `duration_ms`, so a run whose process died stops showing as running on `/runs`. A failure of the sweep is logged and never stops the run.

When adding a pipeline phase, always call it as `withRetry("phaseN", () => runPhaseN(...))`, never directly in `run.ts`.

IMAP ingest reads from the last completed run's `started_at` (earlier `run_date`), floored at `IMAP_LOOKBACK_DAYS` (default 1) and capped at 3 days (`src/ingest/imap-window.ts`, computed once per run in Phase 1), so a delayed or skipped run does not lose mail from the gap; `message_id` dedup makes the overlap safe.

RSS ingest looks back 14 days by default (`RSS_LOOKBACK_DAYS`) so midnight-dated weekly items and short outages are not missed; message IDs deduplicate: RSS (per feed) and IMAP (per batch of 8 parsed mails) check existing ids with one query and bulk insert, and the insert skips a conflicting `raw_items.message_id` instead of failing, since feeds and mail accounts run in parallel and can carry the same id. Each feed fetch records its latest error or success on the feed row, and failures also enter the run error log shown on `/runs`.
