// Section 2's notes: every untargeted personal note plus the targeted ones that match something on
// today's page (a gate-passed mail or SMS, a calendar event, a dated task). Needs the gate's verdict,
// so Phase 3 calls it after the gate.
import { and, eq, inArray } from "drizzle-orm";
import { rawItems } from "../db/schema";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import type { CalendarEvent, TodoItem } from "../ingest/google";
import { selectNotesForItems, type NoteItem } from "../notes/select";
import type { Note } from "../notes/store";
import type { ExtractionWithSource } from "./gate-selection";

const lines = (...parts: (string | null | undefined)[]): string => parts.filter(Boolean).join("\n");

/** Matched against the mail itself, not its classification: a target names words of the mail. */
export async function selectSection2Notes(
  user: TenantId,
  runDate: string,
  personalItems: ExtractionWithSource[],
  events: CalendarEvent[],
  todos: TodoItem[],
): Promise<Note[]> {
  const ids = personalItems.flatMap((i) => (i.extraction.rawItemId ? [i.extraction.rawItemId] : []));
  const mails = ids.length === 0 ? [] : await withPipelineUser(user, (tx) => tx
    .select({ sender: rawItems.sourceName, text: rawItems.rawContent, mailbox: rawItems.accountId })
    .from(rawItems)
    .where(and(eq(rawItems.userId, user), inArray(rawItems.id, ids))));

  const items: NoteItem[] = [
    ...mails,
    ...events.map((e) => ({ text: lines(e.title, e.location, e.description) })),
    // An undated task stands on the list for months and would keep its notes loaded every day.
    ...todos.filter((t) => t.due).map((t) => ({ text: lines(t.title, t.notes) })),
  ];
  return selectNotesForItems(user, "section2", runDate, items);
}
