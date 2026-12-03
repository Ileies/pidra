# Now

See `docs/todo/README.md` for the conventions this list follows.

- Entries Section 1 writes from slot-1 web results carry no refs and never enter `already_told` (`recentlyTold` only reads cited extractions). Record them as told (e.g. store slot-1 results as extractions, or keep a told log) and give them refs.
- Old facts as news are only prompt-guarded. Add an event date to newsletter extraction and drop items older than about 14 days in code.
- One entry per newsletter article and the Section 2 priority levels are prompt-only. Enforce them in code if the prompts do not hold (cap entries per `raw_item_id`; compute the action-center level from due dates).
- `candidateOutcome` in `src/evaluation/baseline.ts` does not know `synthesis_handoff = 'already_told'` yet (it falls to cited/`handoff_unrecorded`). Add an outcome for it.
- Existing `active_topics` rows on prod still carry German domain names (new ones are mapped to English by `canonicalDomain`). Normalise them once.
- Judge the next week of reports for repeats again after the Section 1 repeat judge, the News single-story folding and the slot-1 topic change.
- **[BLOCKER] Tenant activation:** the groundwork cannot run against the live database yet. Migration 0003 forces row level security on `user_id = current_setting('app.user_id')`, so legacy code that sets no `app.user_id` sees zero rows and cannot insert, and `bun run check:tenant-readiness` (`check-tenant-scope.ts --require-all-scoped`) still reports 352 unconverted legacy accesses (`src/pipeline`, dashboard server, jobs, bridge). Legacy writers such as `phase6-memory.ts` also upsert `daily_reports` on `report_date` alone, which 0004 removes as a unique key
- **[BLOCKER] Tenant cutover steps:** convert every legacy access to the tenant-scoped path (or a deliberate owner-only bridge); provision the tenant app role and the session-lookup owner role per `scripts/migrations/README.md`; take a verified backup and rehearse the restore with owner authorization; migrate the owner identity and credential (passkey/PIN); then apply migrations 0001-0013 before deploying code
