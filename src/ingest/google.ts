import { errMessage } from "../util/text";
import { google, type calendar_v3 } from "googleapis";
import { googleAuth } from "./google-client";
import type { TenantId } from "../db/tenant-id";
import { isOwnerAccount } from "../db/owner";
import { timeZoneOrUtc } from "../util/time";
import { CALENDAR_SOURCE, calendarSnapshotRow, primaryCalendarWindow, toCalendarEvent, type CalendarEvent } from "./calendar-events";
import { upsertRawSnapshot, type SnapshotRow } from "./raw-snapshot";

/**
 * Google Calendar and Tasks: ingest (Phase 1, as `raw_items` snapshots) plus the API helpers the
 * calendar/todo skills in skills/ and the quick actions share. Auth comes from ./google-client.
 * `CalendarEvent` lives in ./calendar-events and is re-exported so existing importers keep working.
 */
export type { CalendarEvent } from "./calendar-events";

export interface TodoItem {
  id: string;
  title: string;
  notes: string | null;
  due: string | null;
  list_name: string;
  status: string;
}

export function getCalendarClient() {
  return google.calendar({ version: "v3", auth: googleAuth() });
}

let primaryZone: Promise<string> | undefined;

/**
 * The primary calendar's own zone, which is what a time read out of a mail means when no browser
 * is attached (the unattended pipeline). Cached for the process; UTC when Google does not say, and
 * that fallback is not cached, so the next call asks again.
 */
export function calendarTimeZone(): Promise<string> {
  primaryZone ??= Promise.resolve()
    .then(() => getCalendarClient().calendars.get({ calendarId: "primary" }))
    .then((res) => timeZoneOrUtc(res.data.timeZone))
    .catch((err) => {
      primaryZone = undefined;
      console.warn(`[Ingest/Google] calendar time zone unavailable, using UTC: ${errMessage(err)}`);
      return "UTC";
    });
  return primaryZone;
}

export function getTasksClient() {
  return google.tasks({ version: "v1", auth: googleAuth() });
}

/**
 * The list system-created tasks land in when the caller names none ("To-Do Now", the one the owner
 * checks daily). Configured as a *title*, not an id: ids are opaque per account and `@default` is
 * just whichever list is first.
 */
function defaultTaskListTitle(): string {
  return process.env.GOOGLE_TASKS_DEFAULT_LIST?.trim() || "To-Do Now";
}

// Titles are stable enough to cache for the life of the process, and only hits are cached, so
// a list created after startup is still found on the next lookup.
const taskListIds = new Map<string, string>();

async function taskListIdByTitle(title: string): Promise<string | null> {
  const key = title.toLowerCase();
  const cached = taskListIds.get(key);
  if (cached) return cached;

  const tasks = getTasksClient();
  for (const list of (await tasks.tasklists.list({ maxResults: 50 })).data.items ?? []) {
    if (list.id && list.title) taskListIds.set(list.title.toLowerCase(), list.id);
  }
  return taskListIds.get(key) ?? null;
}

/**
 * Turns a title or id into a tasklist id (the assistant only knows titles). An unknown value passes
 * through unchanged so a real id works; a missing default list falls back to `@default`, never throws.
 */
export async function resolveTaskList(requested?: string | null): Promise<string> {
  const wanted = requested?.trim();
  if (wanted === "@default") return wanted;
  if (wanted) return (await taskListIdByTitle(wanted)) ?? wanted;

  const title = defaultTaskListTitle();
  const id = await taskListIdByTitle(title);
  if (id) return id;

  console.warn(`[Ingest/Google] no tasklist named "${title}", falling back to @default`);
  return "@default";
}

/**
 * The primary calendar's events overlapping `[timeMin, timeMax)`, for a caller that needs a window
 * other than the ingest's seven days (the quick actions check a proposed event's own day).
 */
export async function listCalendarEvents(
  timeMin: string,
  timeMax: string,
  options: { calendarId?: string; query?: string; limit?: number } = {},
): Promise<CalendarEvent[]> {
  const response = await getCalendarClient().events.list({
    calendarId: options.calendarId ?? "primary",
    timeMin,
    timeMax,
    singleEvents: true,
    orderBy: "startTime",
    maxResults: options.limit ?? 50,
    q: options.query || undefined,
  });
  return (response.data.items ?? [])
    .filter((event): event is calendar_v3.Schema$Event & { id: string } => !!event.id)
    .map(toCalendarEvent);
}

/**
 * Calendar and todo rows are snapshots, not an append log (`upsertRawSnapshot`): `message_id`
 * (`calendar:<id>` / `todo:<id>`) has no run date, so an open item is refreshed in place (`run_date`
 * moves to today). One that completes or leaves the window stops being refreshed and drops out of
 * Phase 3's `run_date = today` read on its own.
 */

/** Snapshots the next 7 days of primary-calendar events (max 50). Returns how many were stored. */
export async function ingestGoogleCalendar(user: TenantId, runDate: string): Promise<number> {
  // The credentials are the owner's, from the environment: another account has no Google source yet.
  if (!isOwnerAccount(user)) return 0;
  const calendar = getCalendarClient();

  const response = await calendar.events.list(primaryCalendarWindow(new Date()));

  const rows = (response.data.items ?? []).flatMap((event) => event.id ? [calendarSnapshotRow(event.id, event)] : []);
  const stored = (await upsertRawSnapshot(user, runDate, "calendar", CALENDAR_SOURCE, rows)).length;

  console.log(`[Ingest/Google] ${stored} calendar events`);
  return stored;
}

/** Snapshots every open task across all lists. Returns how many were stored. */
export async function ingestGoogleTasks(user: TenantId, runDate: string): Promise<number> {
  if (!isOwnerAccount(user)) return 0;
  const tasks = getTasksClient();

  const listsResponse = await tasks.tasklists.list({ maxResults: 20 });
  const lists = listsResponse.data.items ?? [];

  let stored = 0;

  for (const list of lists) {
    if (!list.id) continue;

    let pageToken: string | undefined;
    do {
      const tasksResponse = await tasks.tasks.list({
        tasklist: list.id,
        showCompleted: false,
        showHidden: false,
        maxResults: 100,
        pageToken,
      });

      const rows: SnapshotRow[] = [];
      for (const task of tasksResponse.data.items ?? []) {
        if (!task.id || task.status === "completed") continue;

        const content: TodoItem = {
          id: task.id,
          title: task.title ?? "(no title)",
          notes: task.notes ?? null,
          due: task.due ? task.due.split("T")[0] : null,
          list_name: list.title ?? "Tasks",
          status: task.status ?? "needsAction",
        };

        rows.push({ messageId: `todo:${task.id}`, rawContent: JSON.stringify(content), receivedAt: task.updated ?? null });
      }
      stored += (await upsertRawSnapshot(user, runDate, "todo", "Google Tasks", rows)).length;

      pageToken = tasksResponse.data.nextPageToken ?? undefined;
    } while (pageToken);
  }

  console.log(`[Ingest/Google] ${stored} open tasks in today's snapshot`);
  return stored;
}
