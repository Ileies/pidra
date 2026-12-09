# Skills

Skills are TypeScript modules in `skills/`. Each is imported and registered explicitly in `src/skills/loader.ts`, so adding one means a new file plus an entry there (and, to make it usable from the assistant, a place in `SURFACES` in `src/ai/surfaces.ts`). The REST bridge that executes them listens on `127.0.0.1:4000` (`SKILLS_BRIDGE_PORT`/`SKILLS_BRIDGE_HOST`) and is never internet-exposed.

## Risk levels

| Level | Behaviour in `executeSkill()` |
|---|---|
| `low` | Runs immediately. |
| `medium` | Runs immediately, with a prominent log line. |
| `high` | Inserted as `pending` in `skill_executions`; runs only after manual confirmation on `/skills`. |
| `critical` | Always rejected. Blocked on the design work in `docs/todo/later.md`. |

No `critical` skill exists yet.

## Registry

The skills themselves are the files in `skills/`, registered in `src/skills/loader.ts`; each declares its own risk level. Only `send_email` and `propose_prompt_version` are `high`. Every skill is on at least one assistant surface. `INTERACTIVE_SKILLS` in `src/ai/surfaces.ts` (`send_email`, `create_file`) are on every surface except `questions`, whose turns run unattended on untrusted mail text. `EVERYWHERE_SKILLS` (context, report and web reads, notes list and write, all calendar, to-do and question skills) is on all of them; a page adds its own skills on top. `update_calendar_event` is therefore available to the chat, which finds the event id with `list_calendar_events` first.

## Default state

A skill is on until the owner switches it off on `/skills`. The outbound `send_email` skill sets `default_enabled: false` and ships off. The owner turns it on from `/skills`; each call then waits for manual confirmation because its risk level is high.

The state lives in two tables, resolved in `src/skills/overrides.ts`: a skill that is on by default is enabled unless it has a `disabled_skills` row; a skill that is off by default is enabled only if it has an `enabled_skills` row. `EffectiveSkill` reports `default_enabled` next to `enabled`. The dashboard's offline fallback catalog (`dashboard/src/routes/skills/catalog.ts`) marks `send_email` `enabled: false` to match.

## Parameters

A skill takes optional parameters with defaults that keep the old call working, so the model can steer a call (a time window, a result limit, attendees, reminders, a search freshness) without the plain call changing. The shared parsers for Google calls (`intParam`, `boolParam`, `emailList`, `sendUpdatesParam`, `assertExpectedTitle`, `reminderOverrides`, `eventTime`) live in `src/skills/params.ts`; `send_email` uses `src/skills/mail-options.ts` for mail options and `src/skills/mail-policy.ts` for sender lookup and the recipient check. Its optional `account` selects a configured sender or alias; without it, the skill uses the system account and checks every destination (to, cc, bcc, reply-to) against `ALLOWED_EMAIL_RECIPIENTS`, which is empty by default.

- `list_calendar_events` defaults to today plus 14 days; `add_calendar_event` defaults to a 60-minute event when `end` is omitted; `update_calendar_event` given a new start alone keeps the event's length.
- `send_updates` defaults to none, so adding or changing `attendees` does not mail guests unless asked.
- `update_calendar_event`, `delete_calendar_event`, `update_todo_item`, `delete_todo_item` and `complete_todo_item` take an `expected_title` guard: the call fails if the item at that id has a different title, so a wrong id cannot hit the wrong item.
- Every skill declares a required `touches: string[]` on `Skill`: the dashboard store names it writes (`notes`, `todos`, `calendar`, `context`, `contacts`, `questions`, `sources`), `[]` for a skill that only reads or acts outside the system. The chat reports these as `touched` (via `skillTouches()` in `src/ai/chat/tools.ts`) so the open page refreshes; a missing declaration fails `tsc`.
- Adding a skill also means a place in `EVERYWHERE_SKILLS`, a page's list in `SURFACES`, or `INTERACTIVE_SKILLS`; `scripts/check-route-surfaces.ts` fails the build otherwise. The same check fails on a `skills/*.ts` file not registered in `src/skills/loader.ts` (file name equals skill name).

## Execution

All skill calls (REST bridge, pipeline, chat, quick actions) go through `executeSkill(user, ...)` in `src/skills/execute.ts`; `user: TenantId` is the account the call acts for (the bridge passes the owner, `ownerUserId()`). It owns, in order:

1. the `skill_executions` audit row;
2. the enabled check (a skill disabled on `/skills` is rejected);
3. the owner-only gate: `OWNER_ONLY_SKILLS` (`src/skills/loader.ts`) are the skills that act through credentials held in the process environment (the five calendar skills, the five to-do skills, `send_email`); any account but the owner (`isOwnerAccount`) gets a logged `rejected` outcome, whatever the surface or risk level;
4. the surface policy, when the caller supplies a surface (see `docs/architecture-rules.md`, "The assistant's capabilities are per page"); a rejection is logged, not swallowed;
5. the risk gating above.

A skill that spends the shared Brave quota (`run_web_search`, in `BUDGETED_SKILLS`) runs under the account's daily allowance for a non-owner (`docs/operations.md`, "Per-account daily allowances"); a spent allowance is a `failed` outcome.

A parked `high` call is settled by `resolvePendingSkill()` in the same file: it re-checks the owner-only gate, disabled and `critical` at confirmation time (not the surface), and the write is attributed to the owner (`actor: "user"`).

Never call `skill.execute()` directly from a new caller.

`Skill.execute(params, ctx)` receives a `SkillContext`: the account (`user`, which every store call a skill makes must pass on), the `skill_executions` row id, who triggered it, the conversation, and the actor (`user | chat | system`) a write is attributed to, and `timeZone`. The actor is what puts provenance on a `note_revisions` or `context_corrections` row without the chat injecting parameters. `timeZone` is the zone the calendar skills read an offset-less time in: chat sends the browser's zone in the turn context (validated, UTC when missing or invalid) and `executeSkill()` passes it through `ExecutionOptions.timeZone`; every other caller gets UTC.

The `/chat` loop (`src/ai/chat/`) builds its tools from the registry filtered by the page's surface, so the model is only offered skills that are enabled and allowed on that page.
