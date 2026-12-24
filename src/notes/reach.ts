// Tells the writer of a targeted note whether it can ever load: the note is matched against what
// really arrived lately, with the same matcher the pipeline uses. Read by `write_note` and
// `update_note`, because a note that is too narrow or in the wrong scope fails silently.
import { and, eq, gte, inArray } from "drizzle-orm";
import { extractions, rawItems } from "../db/schema";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { daysAgo } from "../util/time";
import { claimItem, matchesItem, type NoteItem } from "./match";
import { isTargeted, reachesStepRow } from "./narrowness";
import { NOTE_STEPS, type NoteStep } from "./steps";
import type { Note } from "./store";

const REACH_DAYS = 60;
const MAX_SENDERS = 5;

/**
 * Which items each step matches targeted notes against; a step in none of these never loads one.
 * Must follow what the steps pass to `selectNotes` / `selectNotesForItems`: a step missing here makes
 * a working note look broken, and the assistant then "repairs" it.
 */
const MAIL_STEPS: readonly NoteStep[] = ["classify", "section2", "actions", "reconcile"];
const EVENT_STEPS: readonly NoteStep[] = ["section2", "reconcile"];
const TASK_STEPS: readonly NoteStep[] = ["section2"];
const CLAIM_STEPS: readonly NoteStep[] = ["section1"];

type Reachable = Pick<Note, "scope" | "steps" | "content" | "appliesTo">;

/** Calendar and task rows are daily snapshots of the same entries as JSON: one item per entry text. Undated tasks are left out, as Section 2 leaves them out. */
function agendaItems(rows: { type: string; raw: string | null }[], type: "calendar" | "todo"): NoteItem[] {
  const texts = new Set<string>();
  for (const row of rows) {
    if (row.type !== type) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(row.raw ?? "{}") as Record<string, unknown>;
    } catch {
      continue;
    }
    if (type === "todo" && !entry.due) continue;
    texts.add([entry.title, entry.location, entry.description, entry.notes].filter(Boolean).join("\n"));
  }
  return [...texts].map((text) => ({ text }));
}

async function recentItems(user: TenantId) {
  const since = daysAgo(REACH_DAYS);
  const [mails, claims, agenda] = await Promise.all([
    withPipelineUser(user, (tx) => tx
      .select({ sender: rawItems.sourceName, text: rawItems.rawContent, mailbox: rawItems.accountId })
      .from(rawItems)
      .where(and(eq(rawItems.userId, user), inArray(rawItems.sourceType, ["personal_email", "sms"]), gte(rawItems.runDate, since)))),
    withPipelineUser(user, (tx) => tx
      .select({ source: rawItems.sourceName, json: extractions.extractedJson })
      .from(extractions)
      .innerJoin(rawItems, and(eq(rawItems.userId, user), eq(rawItems.id, extractions.rawItemId)))
      .where(and(eq(extractions.userId, user), eq(extractions.gatePassed, true), eq(rawItems.sourceType, "newsletter"), gte(extractions.runDate, since)))),
    withPipelineUser(user, (tx) => tx
      .select({ type: rawItems.sourceType, raw: rawItems.rawContent })
      .from(rawItems)
      .where(and(eq(rawItems.userId, user), inArray(rawItems.sourceType, ["calendar", "todo"]), gte(rawItems.runDate, since)))),
  ]);
  return {
    mails: mails as NoteItem[],
    claims: claims.map((c) => claimItem(c.source, c.json)),
    events: agendaItems(agenda, "calendar"),
    tasks: agendaItems(agenda, "todo"),
  };
}

/** "a@x (12), b@y (3) and 4 more" */
function bySender(items: NoteItem[]): string {
  const counts = new Map<string, number>();
  for (const { sender } of items) counts.set(sender ?? "unknown", (counts.get(sender ?? "unknown") ?? 0) + 1);
  const ranked = [...counts].sort((a, b) => b[1] - a[1]);
  const more = ranked.length - MAX_SENDERS;
  return ranked.slice(0, MAX_SENDERS).map(([s, n]) => `${s} (${n})`).join(", ") + (more > 0 ? ` and ${more} more` : "");
}

/** One or two sentences on where the note loads, starting with PROBLEM when it would not have loaded at all. */
export async function describeReach(user: TenantId, note: Reachable): Promise<string> {
  const steps = NOTE_STEPS.filter((step) => reachesStepRow(note, step));
  if (steps.length === 0) {
    return `PROBLEM: this note never loads, because none of its steps (${note.steps.join(", ")}) reads scope ${note.scope}. Change the scope or the steps.`;
  }
  if (!isTargeted(note.appliesTo)) return `It loads on every run in: ${steps.join(", ")}.`;

  const recent = await recentItems(user);
  const kinds = [
    { label: "mails and SMS", scope: "personal", steps: MAIL_STEPS, items: recent.mails },
    { label: "calendar events", scope: "personal", steps: EVENT_STEPS, items: recent.events },
    { label: "dated tasks", scope: "personal", steps: TASK_STEPS, items: recent.tasks },
    { label: "newsletter items", scope: "intel", steps: CLAIM_STEPS, items: recent.claims },
  ].map((kind) => {
    const hits = kind.items.filter((item) => matchesItem(note.appliesTo, item));
    const senders = kind.items === recent.mails && hits.length > 0 ? bySender(hits) : null;
    return { ...kind, hits: hits.length, senders, read: steps.some((s) => kind.steps.includes(s)) };
  });

  const read = kinds.filter((k) => k.read);
  if (read.length === 0) return `PROBLEM: ${steps.join(", ")} never loads a note with a target. Drop the target or add a step that reads single items.`;
  const matched = read.filter((k) => k.hits > 0);
  if (matched.length > 0) {
    const found = matched.map((k) => `${k.hits} of ${k.items.length} ${k.label}${k.senders ? `: ${k.senders}` : ""}`);
    return `Checked against the last ${REACH_DAYS} days, it would have loaded for ${found.join("; ")}.`;
  }

  const looked = read.map((k) => `0 of ${k.items.length} ${k.label}`).join(", ");
  const missed = kinds.find((k) => !k.read && k.hits > 0);
  const advice = missed
    ? `But ${missed.hits} ${missed.label} match${missed.senders ? ` (${missed.senders})` : ""}, which only scope ${missed.scope} with the step ${missed.steps.join(" or ")} reads.`
    : "Check the spelling against a real item, or use a wider target, unless it is about something still to come.";
  return `PROBLEM: checked against the last ${REACH_DAYS} days, it would not have loaded once (${looked}). ${advice}`;
}
