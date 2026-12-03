import { expect, test } from "bun:test";
import { primaryCalendarWindow, toCalendarEvent } from "../src/ingest/calendar-events";

test("projects the timed snapshot, not event links, organizers, conference data or provider metadata", () => {
  const providerEvent = {
    id: "synthetic-regular",
    summary: "A timed appointment",
    start: { dateTime: "2040-04-03T12:00:00+02:00", timeZone: "Europe/Berlin" },
    end: { dateTime: "2040-04-03T13:00:00+02:00", timeZone: "Europe/Berlin" },
    location: "Fixture room",
    description: "Fixture description",
    attendees: [{ email: "one@example.invalid", responseStatus: "accepted" }, {}, { email: "" }, { email: "two@example.invalid" }],
    created: "2040-03-29T12:00:00Z",
    htmlLink: "https://calendar.example.invalid/events/private-url",
    hangoutLink: "https://meeting.example.invalid/private-url",
    conferenceData: { entryPoints: [{ uri: "https://meeting.example.invalid/private-url" }] },
    organizer: { email: "not-an-attendee@example.invalid" },
    recurrence: ["RRULE:FREQ=DAILY"],
  };
  expect(toCalendarEvent(providerEvent)).toEqual({
    id: providerEvent.id, title: providerEvent.summary,
    start: providerEvent.start.dateTime, end: providerEvent.end.dateTime,
    location: providerEvent.location, description: providerEvent.description,
    attendees: ["one@example.invalid", "two@example.invalid"], is_all_day: false,
  });
});

test("keeps all-day calendar dates and existing defaults unchanged", () => {
  expect(toCalendarEvent({ id: "synthetic-all-day", start: { date: "2040-04-03" }, end: { date: "2040-04-04" } })).toEqual({
    id: "synthetic-all-day", title: "(no title)", start: "2040-04-03", end: "2040-04-04",
    location: null, description: null, attendees: [], is_all_day: true,
  });
  expect(toCalendarEvent({ id: "synthetic-without-dates" })).toMatchObject({ start: "", end: "", is_all_day: true });
});

test("explicit clock builds the established seven-day expanded primary read across DST", () => {
  expect(primaryCalendarWindow(new Date("2026-03-28T23:30:00+01:00"))).toEqual({
    calendarId: "primary", timeMin: "2026-03-28T22:30:00.000Z", timeMax: "2026-04-04T22:30:00.000Z",
    singleEvents: true, orderBy: "startTime", maxResults: 50,
  });
});
