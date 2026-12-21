# Now

See `docs/todo/README.md` for the conventions this list follows.

- Entries Section 1 writes from slot-1 web results carry no refs and never enter `already_told` (`recentlyTold` only reads cited extractions). Record them as told (e.g. store slot-1 results as extractions, or keep a told log) and give them refs.
- Old facts as news are only prompt-guarded. Add an event date to newsletter extraction and drop items older than about 14 days in code.
- One entry per newsletter article and the Section 2 priority levels are prompt-only. Enforce them in code if the prompts do not hold (cap entries per `raw_item_id`; compute the action-center level from due dates).
- `candidateOutcome` in `src/evaluation/baseline.ts` does not know `synthesis_handoff = 'already_told'` yet (it falls to cited/`handoff_unrecorded`). Add an outcome for it.
- Existing `active_topics` rows on prod still carry German domain names (new ones are mapped to English by `canonicalDomain`). Normalise them once.
- Judge the next week of reports for repeats again after the Section 1 repeat judge, the News single-story folding and the slot-1 topic change.
- Verify the owner cutover (applied 2026-12-03) on the first scheduled runs: tomorrow's 06:30 pipeline run (the `daily_reports` upsert on `(user_id, report_date)` has never run in production; `journalctl -u pidra-pipeline` on pronix), a dashboard passkey login, and the weekly and monthly jobs when they first fire
- Watch the first runs without the owner bridge (removed 2026-12-05, `docs/operations.md`): the 06:30 pipeline run of 2026-12-06 (`journalctl -u pidra-pipeline` on pronix), the Sunday 02:00 prune, and the owner's dashboard passkey login. None has been observed yet; if one fails on a missing account, the rollback is `applyOwnerBridge` or the pre-removal backup.
- Deploy the per-account sign-in code (`bun run deploy`; the session lookup was applied to production on 2026-12-08 and the preflight now passes, `docs/operations.md` "Per-account sign-in"; apply migration 0016 first, the same deploy ships mail OAuth code that reads its columns, `docs/todo/user.md`), restart-check the dashboard, then observe the owner's passkey login and session under it. Only then issue the first invite (`bun run account invite <email>`).
