// Calendar snapshot projection and query window; importing this module does not load the SDK,
// connector, process environment, or a database.
import type { calendar_v3 } from "googleapis";
import { DAY_MS } from "../util/time";

export type CalendarProviderEvent = Pick<calendar_v3.Schema$Event,
  "id" | "summary" | "start" | "end" | "location" | "description" | "attendees" | "created"
>;

/** Start/end are provider ISO instants, or a bare YYYY-MM-DD for an all-day event. */
export interface CalendarEvent {
  id: string;
  title: string;
  start: string;
  end: string;
  location: string | null;
  description: string | null;
  attendees: string[];
  is_all_day: boolean;
}

export function toCalendarEvent(event: CalendarProviderEvent & { id: string }): CalendarEvent {
  return {
    id: event.id,
    title: event.summary ?? "(no title)",
    start: event.start?.dateTime ?? event.start?.date ?? "",
    end: event.end?.dateTime ?? event.end?.date ?? "",
    location: event.location ?? null,
    description: event.description ?? null,
    attendees: (event.attendees ?? []).map((attendee) => attendee.email!).filter(Boolean),
    is_all_day: !event.start?.dateTime,
  };
}

/** `raw_items.source_name` of every calendar snapshot row. */
export const CALENDAR_SOURCE = "Google Calendar";

/** The `raw_items` snapshot of one provider event: keyed `calendar:<id>`, the projection as content, the provider's creation time. */
export function calendarSnapshotRow(id: string, event: CalendarProviderEvent) {
  return {
    messageId: `calendar:${id}`,
    rawContent: JSON.stringify(toCalendarEvent({ ...event, id })),
    receivedAt: event.created ?? null,
  };
}

/** The existing primary-calendar read, in elapsed days from the caller's explicit clock. */
export function primaryCalendarWindow(now: Date) {
  return {
    calendarId: "primary",
    timeMin: now.toISOString(),
    timeMax: new Date(now.getTime() + 7 * DAY_MS).toISOString(),
    singleEvents: true,
    orderBy: "startTime",
    maxResults: 50,
  } as const;
}
export type PrimaryCalendarWindow = ReturnType<typeof primaryCalendarWindow>;
