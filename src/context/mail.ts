/**
 * Read side of the reader's own mail and SMS for the assistant (the `read_mail` skill): search, one
 * mail in full, or who writes to a mailbox. Only what the pipeline ingested (`raw_items`), never IMAP.
 * Everything it returns was written by outsiders: callers hand it to a model as evidence, not instructions.
 */
import { and, desc, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import { rawItems } from "../db/schema";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { squash } from "../util/text";
import { matchAllTokens, tokenize } from "./lookup";

export const MAIL_TYPES = ["personal_email", "sms"];

export interface MailFilter {
  /** Every word must appear in the sender, the subject or the text. */
  query?: string;
  /** Substring of the sender's address or number. */
  sender?: string;
  /** Substring of the login of the reader's mailbox it arrived in. */
  mailbox?: string;
  from?: string;
  to?: string;
}

export interface MailHit {
  id: string;
  date: string;
  sender: string;
  mailbox: string | null;
  subject: string | null;
  body: string;
}

const columns = {
  id: rawItems.id, date: rawItems.runDate, sender: rawItems.sourceName, mailbox: rawItems.accountId, raw: rawItems.rawContent,
};

/** `raw_content` of a mail is "Subject: ...\nFrom: ...\n\n<body>" (`src/ingest/imap.ts`); an SMS has no header. */
export function splitMail(raw: string | null): { subject: string | null; body: string } {
  const text = raw ?? "";
  const subject = text.match(/^Subject: (.*)$/m)?.[1]?.trim() || null;
  const cut = text.indexOf("\n\n");
  return { subject, body: squash(cut >= 0 ? text.slice(cut + 2) : text) };
}

const toHit = (row: { id: string; date: string; sender: string | null; mailbox: string | null; raw: string | null }): MailHit =>
  ({ id: row.id, date: row.date, sender: row.sender ?? "unknown", mailbox: row.mailbox, ...splitMail(row.raw) });

function conditions(user: TenantId, filter: MailFilter): SQL | undefined {
  const contains = (column: SQL, value: string | undefined) => (value?.trim() ? [matchAllTokens([column], [value.trim().toLowerCase()])] : []);
  return and(
    eq(rawItems.userId, user),
    inArray(rawItems.sourceType, MAIL_TYPES),
    ...(filter.query?.trim() ? [matchAllTokens([sql`${rawItems.sourceName}`, sql`${rawItems.rawContent}`], tokenize(filter.query))] : []),
    ...contains(sql`${rawItems.sourceName}`, filter.sender),
    ...contains(sql`${rawItems.accountId}`, filter.mailbox),
    ...(filter.from ? [gte(rawItems.runDate, filter.from)] : []),
    ...(filter.to ? [lte(rawItems.runDate, filter.to)] : []),
  );
}

/** Newest first. */
export async function searchMail(user: TenantId, filter: MailFilter, limit: number): Promise<MailHit[]> {
  const rows = await withPipelineUser(user, (tx) => tx.select(columns).from(rawItems)
    .where(conditions(user, filter)).orderBy(desc(rawItems.runDate), desc(rawItems.receivedAt)).limit(limit));
  return rows.map(toHit);
}

export async function getMail(user: TenantId, id: string): Promise<MailHit | null> {
  const [row] = await withPipelineUser(user, (tx) => tx.select(columns).from(rawItems)
    .where(and(eq(rawItems.id, id), conditions(user, {}))).limit(1));
  return row ? toHit(row) : null;
}

/** Who wrote, how often and until when: what a mailbox or a domain is made of. Busiest first. */
export async function mailSenders(user: TenantId, filter: MailFilter, limit: number) {
  return withPipelineUser(user, (tx) => tx
    .select({ sender: rawItems.sourceName, mailbox: rawItems.accountId, count: sql<number>`count(*)::int`, last: sql<string>`max(${rawItems.runDate})::text` })
    .from(rawItems)
    .where(conditions(user, filter))
    .groupBy(rawItems.sourceName, rawItems.accountId)
    .orderBy(desc(sql`count(*)`))
    .limit(limit));
}
