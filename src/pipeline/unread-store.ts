// Loads what `unread.ts` puts into a briefing: the day's mails, SMS and newsletters that Phase 2 has no result for.
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { emailAccounts, extractions, rawItems, sourceQuality } from "../db/schema";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { splitMail } from "../util/mail-text";
import { EXTRACTABLE_SOURCE_TYPES } from "./phase2-core";
import { loadImportantSenders } from "./tenant-extraction-store";
import type { UnreadItem } from "./unread";

/**
 * Items whose reading failed or never happened, not those of a source the reader switched off. Asks what is missing
 * rather than what was recorded as failed, so it holds however far Phase 2 got. An SMS without any row may have arrived
 * during this very run, and the next one picks it up (`ingest/sms.ts`), so it is not reported here.
 */
export async function loadUnread(
  user: TenantId, runDate: string, contacts: { identifier: string; name: string | null }[],
): Promise<UnreadItem[]> {
  const rows = await withPipelineUser(user, (tx) => tx.select({
    extractionId: extractions.id, sourceType: rawItems.sourceType, sender: rawItems.sourceName, mailbox: rawItems.accountId, receivedAt: rawItems.receivedAt,
    // The header carries the title. Bodies are only needed of an SMS, which has nothing else.
    text: sql<string | null>`case when ${rawItems.sourceType} = 'sms' then ${rawItems.rawContent} else split_part(${rawItems.rawContent}, E'\\n\\n', 1) end`,
  }).from(rawItems)
    .leftJoin(extractions, and(eq(extractions.userId, rawItems.userId), eq(extractions.rawItemId, rawItems.id)))
    .leftJoin(sourceQuality, and(eq(sourceQuality.userId, rawItems.userId), eq(sourceQuality.sourceName, rawItems.sourceName)))
    .where(and(
      eq(rawItems.userId, user), eq(rawItems.runDate, runDate), inArray(rawItems.sourceType, [...EXTRACTABLE_SOURCE_TYPES]),
      or(eq(extractions.aiFailed, true), and(isNull(extractions.id), ne(rawItems.sourceType, "sms"))), sql`${sourceQuality.isActive} IS DISTINCT FROM FALSE`,
    )));
  if (rows.length === 0) return [];

  const [important, throwaway] = await Promise.all([
    loadImportantSenders(user, runDate),
    withPipelineUser(user, (tx) => tx.select({ login: emailAccounts.user }).from(emailAccounts)
      .where(and(eq(emailAccounts.userId, user), eq(emailAccounts.kind, "spam")))),
  ]);
  const logins = new Set(throwaway.map((row) => row.login));
  const names = new Map(contacts.map((contact) => [contact.identifier.toLowerCase(), contact.name]));

  return rows.map(({ text, mailbox, ...row }) => {
    const address = row.sender?.toLowerCase() ?? "";
    return {
      ...row,
      title: row.sourceType === "sms" ? splitMail(text).body : text?.match(/^(?:Subject|Title): (.*)$/m)?.[1] ?? null,
      contactName: names.get(address) ?? null,
      known: names.has(address) || important.has(address),
      throwaway: mailbox !== null && logins.has(mailbox),
    };
  });
}
