// Section 2 written by code, the last resort when the model cannot be reached on flex or standard: the
// mails and SMS that passed the gate, the calendar and the dated to-dos as a plain list under
// `## Personal Action Center`, in the shape `report-json.ts` parses. Pure, so it is testable;
// `phase5-synthesis.ts` runs it.
import type { CalendarEvent, TodoItem } from "../ingest/google";
import { addDays, isLocalDate } from "../util/time";
import { inlineText } from "../util/text";
import type { ExtractionWithSource } from "./gate-selection";
import { withMailOverview, type MailOverview } from "./mail-reading";
import { senderLabel, withUnreadMails, type UnreadItem } from "./unread";

/** Mail and SMS bullets, most urgent first, before the rest are only counted. */
export const FALLBACK_MAIL_ENTRIES = 50;
/** To-dos due within this many days are mentioned. */
const TODO_DAYS = 7;

export const SECTION2_FALLBACK_NOTE = "_The model did not answer in time, so this section is a plain list of today's important mails, your appointments and due to-dos, without a written summary._";

export interface Section2FallbackInputs {
  personalItems: ExtractionWithSource[];
  /** Mail subjects by raw item id. A mail without one is named by its sender alone. */
  subjects: ReadonlyMap<string, string>;
  contacts: { identifier: string; name: string | null }[];
  calendarItems: CalendarEvent[];
  todoItems: TodoItem[];
  mailOverview: MailOverview | null;
  unread: UnreadItem[];
}

const HEADINGS = ["Critical", "High priority", "Normal", "Mentions"] as const;
type Heading = (typeof HEADINGS)[number];

const dayName = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });

/** The day of a date or ISO instant as it is written, which is the reader's own: the provider sends their offset. */
function dayOf(value: unknown): string | null {
  const day = typeof value === "string" ? value.slice(0, 10) : "";
  return isLocalDate(day) ? day : null;
}

function timeOf(value: string): string {
  const time = /^.{10}T(\d{2}:\d{2})/.exec(value)?.[1];
  return time ? `${time}${value.endsWith("Z") ? " UTC" : ""}` : "";
}

function dueText(value: unknown, runDate: string): string {
  const day = dayOf(value);
  if (!day) return "";
  if (day === runDate) return "Due today.";
  return `${day < runDate ? "Was due" : "Due"} ${dayName(day)}.`;
}

/** The classifier's own urgency. A throwaway address, where phishing is common, never reaches Critical. */
function mailHeading(json: Record<string, unknown>): Heading {
  if (json.urgency === "critical") return json.mailbox === "spam" ? "High priority" : "Critical";
  return json.urgency === "high" ? "High priority" : "Normal";
}

interface MailLine { heading: Heading; due: string; text: string; ids: string[] }

/** One line per mail, and one for several that say the same: same sender, subject and action. */
function mailLines({ personalItems, subjects, contacts }: Section2FallbackInputs, runDate: string): MailLine[] {
  const names = new Map(contacts.map((c) => [c.identifier.toLowerCase(), c.name]));
  const lines = new Map<string, MailLine>();
  for (const { extraction, sourceName, sourceType } of personalItems) {
    const json = (extraction.extractedJson ?? {}) as Record<string, unknown>;
    const from = senderLabel(sourceName, names.get((sourceName ?? "").toLowerCase()));
    const title = inlineText(subjects.get(extraction.rawItemId ?? ""), 160) || (sourceType === "sms" ? "SMS" : "Mail");
    const action = inlineText(json.action_required, 300);
    const text = [
      `**${title}** from ${from}${action ? `: ${/[.!?]$/.test(action) ? action : `${action}.`}` : "."}`,
      dueText(json.deadline, runDate),
      json.mailbox === "spam" ? "It came to a throwaway address." : "",
    ].filter(Boolean).join(" ");
    const heading = mailHeading(json);
    const same = lines.get(`${heading} ${text}`);
    if (same) same.ids.push(extraction.id);
    else lines.set(`${heading} ${text}`, { heading, due: dayOf(json.deadline) ?? "9999", text, ids: [extraction.id] });
  }
  return [...lines.values()].sort((a, b) => HEADINGS.indexOf(a.heading) - HEADINGS.indexOf(b.heading) || a.due.localeCompare(b.due));
}

/** Today's events under High priority. A later one is a mention, once however often it repeats. */
function eventLines(events: CalendarEvent[], runDate: string): [Heading, string][] {
  const today: string[] = [];
  const later = new Map<string, string[]>();
  for (const event of events) {
    const start = dayOf(event.start);
    if (!start) continue;
    const title = inlineText(event.title, 160) || "Appointment";
    const time = event.is_all_day ? "" : timeOf(event.start);
    if (start > runDate) {
      later.set(title, [...(later.get(title) ?? []), `${dayName(start)}${time ? ` at ${time}` : ""}`]);
      continue;
    }
    const until = event.is_all_day ? "" : timeOf(event.end ?? "");
    // One that began on an earlier day and is still running has no start time worth giving.
    const when = start < runDate ? "today, already running" : time ? `today at ${time}${until && dayOf(event.end) === runDate ? ` to ${until}` : ""}` : "today, all day";
    const place = inlineText(event.location, 120);
    today.push(`**${title}** ${when}.${place ? ` Place: ${place}.` : ""}`);
  }
  return [
    ...today.map((text): [Heading, string] => ["High priority", text]),
    ...[...later].map(([title, days]): [Heading, string] => ["Mentions", `**${title}** on ${days.join(", ")}.`]),
  ];
}

/** Dated to-dos only: an undated one stands on the list for months and would be a daily reminder. */
function todoLines(todos: TodoItem[], runDate: string): [Heading, string][] {
  const horizon = addDays(runDate, TODO_DAYS);
  return todos.flatMap((todo): [Heading, string][] => {
    const due = dayOf(todo.due);
    if (!due || due > horizon) return [];
    return [[due > runDate ? "Mentions" : "Normal", `To-do: **${inlineText(todo.title, 160) || "Untitled"}**. ${dueText(due, runDate)}`]];
  });
}

/**
 * The section, never empty of its heading. Mails keep their refs, so deep links, quick actions and
 * `included_in_report` work as usual. It carries no SYSTEM block: no contact or note is written that day.
 */
export function renderSection2Fallback(inputs: Section2FallbackInputs, runDate: string): string {
  const bullets = new Map<Heading, string[]>(HEADINGS.map((heading) => [heading, []]));
  const mails = mailLines(inputs, runDate);
  for (const { heading, text, ids } of mails.slice(0, FALLBACK_MAIL_ENTRIES)) {
    bullets.get(heading)!.push(`- ${text}${ids.length > 1 ? ` (${ids.length} times)` : ""} <!--refs:${ids.join(",")}-->`);
  }
  for (const [heading, text] of [...eventLines(inputs.calendarItems, runDate), ...todoLines(inputs.todoItems, runDate)]) {
    bullets.get(heading)!.push(`- ${text}`);
  }
  const left = mails.slice(FALLBACK_MAIL_ENTRIES).reduce((total, { ids }) => total + ids.length, 0);
  if (left > 0) {
    // The overview's own bullet links to the same page, and is only added while the text does not.
    const link = inputs.mailOverview ? "" : ` [All mails](/${runDate}/triage)`;
    bullets.get("Mentions")!.push(`- ${left} more mails that may matter did not fit into this list.${link}`);
  }

  const groups = [...bullets].filter(([, list]) => list.length > 0);
  // Inside the first group: directly under the `##` the parser would file the note under Normal, below what is urgent.
  const body = groups.length > 0
    ? groups.map(([heading, list], index) => `### ${heading}\n\n${index === 0 ? `${SECTION2_FALLBACK_NOTE}\n\n` : ""}${list.join("\n")}`)
    : [SECTION2_FALLBACK_NOTE, ...(inputs.unread.some((item) => item.sourceType !== "newsletter") ? [] : ["Nothing to list today."])];
  return withMailOverview(withUnreadMails(["## Personal Action Center", ...body].join("\n\n"), inputs.unread, runDate), inputs.mailOverview);
}
