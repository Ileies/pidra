import { and, eq, inArray } from "drizzle-orm";
import { extractions, rawItems } from "../../db/schema";
import type { TenantId } from "../../db/tenant-id";
import { withPipelineUser } from "../../db/tenant";
import { parseJsonRows } from "../../util/json";
import type { TodoItem } from "../../ingest/google";
import { stripControlChars } from "../../util/text";

/** Enough for any real appointment mail; a newsletter-length automated mail is cut. */
const MAIL_CHARS = 6000;

export interface Mail {
  shortId: string;
  /** Every extraction of this mail on this run: Phase 2 can leave several, and any may be cited. */
  extractionIds: string[];
  sourceType: string;
  /** Sender address or phone number (`raw_items.source_name`); what a note's `applies_to.senders` matches. */
  sender: string | null;
  /** The reader's mailbox it arrived in, for `applies_to.mailboxes`; null for SMS. */
  mailbox: string | null;
  receivedAt: string | null;
  text: string;
  classification: Record<string, unknown>;
}

/**
 * The mails the agent may act on. Grouped by raw item, because one mail can still carry several
 * extraction rows (Phase 2 replaces failed attempts but keeps a successful one) and the report may
 * cite any of them.
 */
export async function candidateMails(user: TenantId, runDate: string): Promise<Mail[]> {
  const rows = await withPipelineUser(user, (tx) => tx
    .select({
      extractionId: extractions.id,
      rawItemId: rawItems.id,
      sourceType: rawItems.sourceType,
      sender: rawItems.sourceName,
      mailbox: rawItems.accountId,
      receivedAt: rawItems.receivedAt,
      rawContent: rawItems.rawContent,
      json: extractions.extractedJson,
      gatePassed: extractions.gatePassed,
      gateReason: extractions.gateReason,
    })
    .from(extractions)
    .innerJoin(rawItems, and(eq(rawItems.userId, user), eq(rawItems.id, extractions.rawItemId)))
    .where(and(eq(extractions.userId, user), eq(extractions.runDate, runDate), inArray(rawItems.sourceType, ["personal_email", "sms"]))));

  const byMail = new Map<string, Mail>();
  for (const row of rows) {
    const json = (row.json ?? {}) as Record<string, unknown>;
    const flagged = json.calendar_event_suggested === true || json.todo_suggested === true;
    if (!row.gatePassed && !(row.gateReason === "automated_low_urgency" && flagged)) continue;

    const existing = byMail.get(row.rawItemId);
    if (existing) {
      existing.extractionIds.push(row.extractionId);
      continue;
    }
    byMail.set(row.rawItemId, {
      shortId: `m${byMail.size + 1}`,
      extractionIds: [row.extractionId],
      sourceType: row.sourceType,
      sender: row.sender,
      mailbox: row.mailbox,
      receivedAt: row.receivedAt,
      text: stripControlChars(row.rawContent ?? "").slice(0, MAIL_CHARS),
      classification: {
        type: json.type ?? null,
        urgency: json.urgency ?? null,
        deadline: json.deadline ?? null,
        action_required: json.action_required ?? null,
      },
    });
  }
  return [...byMail.values()];
}

/** Every open task, not the 40 Phase 3 ranks for Section 2: "already on the list" needs the whole list. */
export async function openTodos(user: TenantId, runDate: string): Promise<TodoItem[]> {
  const rows = await withPipelineUser(user, (tx) => tx
    .select({ rawContent: rawItems.rawContent })
    .from(rawItems)
    .where(and(eq(rawItems.userId, user), eq(rawItems.runDate, runDate), eq(rawItems.sourceType, "todo"))));
  return parseJsonRows<TodoItem>(rows);
}
