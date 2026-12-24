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

/** Which items a step matches targeted notes against; the steps not named here never load one. */
const MAIL_STEPS: readonly NoteStep[] = ["classify", "section2", "actions"];
const CLAIM_STEPS: readonly NoteStep[] = ["section1"];

type Reachable = Pick<Note, "scope" | "steps" | "content" | "appliesTo">;

async function recentItems(user: TenantId): Promise<{ mails: NoteItem[]; claims: NoteItem[] }> {
  const since = daysAgo(REACH_DAYS);
  const [mails, claims] = await Promise.all([
    withPipelineUser(user, (tx) => tx
      .select({ sender: rawItems.sourceName, text: rawItems.rawContent, mailbox: rawItems.accountId })
      .from(rawItems)
      .where(and(eq(rawItems.userId, user), inArray(rawItems.sourceType, ["personal_email", "sms"]), gte(rawItems.runDate, since)))),
    withPipelineUser(user, (tx) => tx
      .select({ source: rawItems.sourceName, json: extractions.extractedJson })
      .from(extractions)
      .innerJoin(rawItems, and(eq(rawItems.userId, user), eq(rawItems.id, extractions.rawItemId)))
      .where(and(eq(extractions.userId, user), eq(extractions.gatePassed, true), eq(rawItems.sourceType, "newsletter"), gte(extractions.runDate, since)))),
  ]);
  return { mails, claims: claims.map((c) => claimItem(c.source, c.json)) };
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

  const { mails, claims } = await recentItems(user);
  const mailHits = mails.filter((item) => matchesItem(note.appliesTo, item));
  const claimHits = claims.filter((item) => matchesItem(note.appliesTo, item));
  const readsMail = steps.some((s) => MAIL_STEPS.includes(s));
  const readsClaims = steps.some((s) => CLAIM_STEPS.includes(s));

  const found = [
    ...(readsMail ? [`${mailHits.length} of ${mails.length} mails and SMS${mailHits.length > 0 ? `: ${bySender(mailHits)}` : ""}`] : []),
    ...(readsClaims ? [`${claimHits.length} of ${claims.length} newsletter items`] : []),
  ];
  if (found.length === 0) return `PROBLEM: ${steps.join(", ")} never loads a note with a target. Drop the target or add a step that reads single items.`;
  if ((readsMail && mailHits.length > 0) || (readsClaims && claimHits.length > 0)) {
    return `Checked against the last ${REACH_DAYS} days, it would have loaded for ${found.join(" and ")}.`;
  }

  const elsewhere = !readsMail && mailHits.length > 0
    ? ` But ${mailHits.length} mails and SMS match (${bySender(mailHits)}), which only scope personal reads.`
    : !readsClaims && claimHits.length > 0
      ? ` But ${claimHits.length} newsletter items match, which only scope intel reads.`
      : " Check the spelling against a real item, or use a wider target, unless it is about something still to come.";
  return `PROBLEM: checked against the last ${REACH_DAYS} days, it would not have loaded once (${found.join(" and ")}).${elsewhere}`;
}
