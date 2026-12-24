# Context Builder architecture

The Context Builder (`context-builder/`) builds a long-term context document from personal email, Google Tasks, Google Keep and GitHub, and seeds `contacts` and the standing rules in Keep as `personal` notes, in the shared Postgres database. It runs monthly on pronix as the `context-builder` job (`pidra-context-builder` timer) or by hand through the root Bun scripts. Setup, commands and recovery are in [`context-builder/README.md`](../context-builder/README.md).

## Data flow

1. **Inventory.** `run.ts` picks a mode (below) and inventories the sources. Email accounts come from the shared `email_accounts` table; only `personal` and `work` mailboxes are read (`describesTheReader`; `news` and `spam` ones say nothing about the reader), and switched-off mailboxes are not read at all. Only personal mail inside the lookback window is read (`CONTEXT_BUILDER_EMAIL_YEARS`, default 3). The fetcher reads headers first and skips automated senders and message IDs already indexed.
2. **Fetch.** Tasks and GitHub (owner only, see "Accounts") are refetched in full on every run, since both change. Keep notes come from an in-process TypeScript client of Keep's private sync API (`sources/keep-api.ts`, read-only); `sources/keep.ts` drops excluded labels before any consumer sees them (the invariant is in `docs/architecture-rules.md`, the configuration in the README).
3. **Extraction.** Email and Keep items go through strict-schema JSON extraction via `src/ai/openai.ts`, which supplies `store: false`, the flex tier and retries. Each extraction is stored per item in `context_builder_indexed_items`. Synthesis sees compressed extractions and source summaries, never raw email HTML.
4. **Synthesis.** Separate calls summarise contacts, tasks, Keep and GitHub; a final call builds the document. In update mode the final call patches the newest usable prior document with the new material. Contact and Keep summaries use the full stored extraction corpus even then, so a small delta cannot collapse them. Active `context_corrections` are passed to full and patch synthesis and outrank old harvested text.
5. **Output.** The four source summaries and `fullContext` are written to `context_builder_runs.document`, which is what the daily pipeline loads. `output/builder.ts` also writes `context-YYYY-MM-DD.json` and `.md` to `DATA_DIR/context-builder/output/` (default `./data/...`; or `CONTEXT_BUILDER_OUTPUT_DIR`) as an archival copy that nothing reads back. The two seed writers (contacts, rule notes) run independently, so one failing does not skip the other.

The files hold the summaries and the document, not raw bodies or the full corpus. Updates and recovery runs rebuild from the per-item index instead.

## Modes and state

| Mode | Selected by | Work |
|---|---|---|
| Full | No completed harvest yet, or `--full` | Scans every eligible item and builds a new document. |
| Update | Default after a completed run, or `--update` | Extracts unseen email and Keep items, refreshes Tasks and GitHub, patches the prior document. |
| Resume | Plain invocation after an interrupted run | Reuses extractions already stored under the running DB row. |
| Dry run | `--dry-run` | Reports counts from a fetched inventory; no model calls, no run-state writes. |
| From index | `--from-index` | Rebuilds synthesis, output and seeds from stored extractions with a full synthesis; Tasks and GitHub are refetched. |
| Seed only | `--seed-only` | Reapplies the two DB seeds (contacts, rule notes) from stored extractions; no fetch, no model calls. |

State lives in three places: `context_builder_runs` (status, the document, item counts), `context_builder_indexed_items` (the persistent skip set and stored extraction JSON) and, on the machine that ran it, `.checkpoint.json` (a progress snapshot that is written but never read back: resume runs from the DB row) and `errors.json` (error records persisted across runs), both under `DATA_DIR/context-builder` (the owner's) or the account's own directory (below). An update whose delta exceeds 30% of the index prints a full-rebuild recommendation and proceeds. `hasCompletedRun(user)` (`run-tracking.ts`) is what separates a first build from the monthly delta.

## Accounts

The Context Builder runs per account: `runContextBuilder(user, ...)` takes the account first. The CLI entry reads it from `PIDRA_CONTEXT_BUILDER_USER` and falls back to `ownerUserId()`; the dashboard sets that variable on its child and leaves `PIDRA_OWNER_USER_ID` as deployed, because that variable decides whose credentials are the owner's (`isOwnerAccount`) and handing it to a non-owner child would expose the owner's Keep, Tasks and GitHub.

- **Files.** `contextBuilderDirFor(user)` and `contextBuilderOutputDirFor(user)` (`src/config/data-dir.ts`): the owner keeps the original `DATA_DIR/context-builder/` (and `CONTEXT_BUILDER_OUTPUT_DIR`), every other account gets `DATA_DIR/context-builder/accounts/<id>/` with its own `.checkpoint.json`, `errors.json`, `.dashboard-run.log` and `output/`. `context-builder/workdir.ts` holds the current directory (`runContextBuilder` sets it through `useWorkDir(user)`; `checkpoint.ts` and `errors.ts` read it); a process runs one build at a time. The Keep token file stays shared: it is the owner's.
- **Sources.** Keep, Google Tasks and GitHub use credentials from the environment, so they are fetched for the owner only. Another account harvests its stored mailboxes only.
- **Starting from the dashboard.** The dashboard tracks one child per account. A non-owner start is refused with 429 while its newest run (of any outcome) is younger than `CONTEXT_BUILDER_MIN_INTERVAL_HOURS` (default 24, 0 disables), because a harvest reads a whole mailbox and costs model spend that no allowance covers. The owner is exempt.

A failed source does not abort the run; synthesis uses what arrived. Check `errors.json` timestamps and source counts before treating a completed run as full coverage.

## Document contract and daily use

`fullContext` must contain exactly five numbered level-one sections, headed `# 1.` to `# 5.` in order:

1. Identity & Relationships
2. Active Projects & Commitments
3. Knowledge Domains & Interests
4. Standing Context
5. Technical Profile

`pickSections` (`src/pipeline/long-term-context.ts`) splits on those headings. The daily personal synthesis gets sections 1, 2 and 4 (`PIPELINE_CONTEXT_SECTIONS_PERSONAL`), the intelligence synthesis 3 and 5 (`..._INTEL`), and the fields news desk only 3 (`..._NEWS`).

Both Context Builder synthesis prompts share one `DOCUMENT_STRUCTURE` constant. `phases/synthesize.ts` checks the result: a patch missing a section is rebuilt in full, and a document that still fails is not recorded, so the last good harvest stays the newest one. Update mode patches the newest run whose document parses, and the daily pipeline likewise scans the last five completed runs for a usable document.

`context_builder_runs.document` is the only place the harvest is read from, which makes it independent of which machine ran it: the daily loader, update mode's `loadPreviousDocument` and the dashboard read nothing from disk. A completed run with only `output_path` set counts as "recorded no document" and is skipped. The `output_path` column and the archival `context-YYYY-MM-DD.json`/`.md` files stay, but nothing reads them, and the deploy no longer sends them to pronix.

The harvested document, entities and contacts are read-only inputs to the daily pipeline; corrections go through `src/context/corrections.ts`. Standing rules are the exception: they are ordinary notes, a separate mutable layer (`docs/architecture-rules.md`). Seeding rules:

- Contact seeds key on email address and preserve locked corrections. Corpus categories, action-required counts and email counts are set only on insert; the first two were backfilled once for existing contacts.
- Standing rules from Keep seed `personal` notes through `seedRuleNotes` and `seedHarvestedNotes` (`src/notes/store.ts`), keyed by `notes.source_key = keep_rule_<note_id>`. An existing key is never overwritten or resurrected (a trashed or edited rule stays as it is); only an untouched live note follows a changed Keep note.

The daily pipeline also runs with no harvest at all, with less personal context. The monthly job refreshes that context and is not on the critical path.
