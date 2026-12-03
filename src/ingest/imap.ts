import type Imap from "imap";
import { and, eq } from "drizzle-orm";
import { ingestDrops, rawItems, sourceQuality } from "../db";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { existingMessageIds } from "./known-messages";
import { parseImapMessage, prepareImapMessage } from "./imap-message";
import { openImap } from "./imap-client";
import { imapSince } from "./imap-window";
import { findUnsubscribeLink } from "./unsubscribe";
import type { NewsletterConfig } from "../config/newsletter-sources";
import type { EmailAccount } from "../config/email-accounts";

const PARSE_BATCH = 8;

function fetchMessagesSince(imap: Imap, folder: string, since: Date): Promise<Buffer[]> {
  return new Promise((resolve, reject) => {
    imap.openBox(folder, true, (err) => {
      if (err) return reject(err);

      imap.search([["SINCE", since]], (err, uids) => {
        if (err) return reject(err);
        if (uids.length === 0) return resolve([]);

        const buffers: Buffer[] = [];
        const fetch = imap.fetch(uids, { bodies: "" });

        fetch.on("message", (msg) => {
          const chunks: Buffer[] = [];
          msg.on("body", (stream) => {
            stream.on("data", (chunk) => chunks.push(chunk));
            stream.on("end", () => buffers.push(Buffer.concat(chunks)));
          });
        });

        fetch.once("error", reject);
        fetch.once("end", () => resolve(buffers));
      });
    });
  });
}

/**
 * Phase 1 IMAP ingest for one account: fetches mail since `since` into `raw_items` (`message_id`
 * dedupes) and logs discarded mails to `ingest_drops`. `since` is `imapSinceForRun` (last completed
 * run, 1 to 3 days back); omitted, it is `IMAP_LOOKBACK_DAYS` (default 1) before now. News accounts are
 * classified newsletter vs personal by ./sources.ts; the first mail of each newsletter source also
 * fills `source_quality.unsubscribe_url`. `checkedUnsubscribeSources` is shared across accounts and
 * mutated. Returns how many items were stored. Connection errors throw. Every write is its own short
 * scoped unit for `user`; the mailbox fetch and the unsubscribe fallback run with no DB connection held.
 */
export async function ingestImapAccount(user: TenantId, account: EmailAccount, runDate: string, newsletterConfig: NewsletterConfig, rssSourceNames: Set<string>, checkedUnsubscribeSources: Set<string>, sinceOverride?: Date): Promise<number> {
  console.log(`[Ingest/IMAP] [${account.user}] Connecting to ${account.host}...`);

  const imap = await openImap(account);
  const since = sinceOverride ?? imapSince(new Date(), null, parseInt(process.env.IMAP_LOOKBACK_DAYS ?? "1"));

  let raw: Buffer[];
  try {
    raw = await fetchMessagesSince(imap, account.folder ?? "INBOX", since);
  } finally {
    imap.end();
  }

  console.log(`[Ingest/IMAP] [${account.user}] Fetched ${raw.length} messages`);

  // This account's drops for this date are rewritten, not appended to: Phase 1 is wrapped in
  // `withRetry`, and three attempts must not read as three times the mail.
  await withPipelineUser(user, (tx) => tx.delete(ingestDrops)
    .where(and(eq(ingestDrops.userId, user), eq(ingestDrops.runDate, runDate), eq(ingestDrops.accountId, account.user))));

  let stored = 0;
  let dropped = 0;
  const seen = new Set<string>();
  const policy = { accountId: account.user, ignore: account.ignore, isNewsAccount: account.isNewsAccount, newsletterConfig, rssSourceNames };

  for (let start = 0; start < raw.length; start += PARSE_BATCH) {
    const batch = await Promise.all(raw.slice(start, start + PARSE_BATCH).map(parseImapMessage));
    const known = await existingMessageIds(user, batch.flatMap((p) => (p.messageId ? [p.messageId] : [])));
    const drops: (typeof ingestDrops.$inferInsert)[] = [];
    const items: (typeof rawItems.$inferInsert)[] = [];

    for (const parsed of batch) {
      // A duplicate of an already stored item is not a drop. Keep the classifier/cleaner shared
      // with the scoped fixture while preserving this adapter's existing lookup and side effects.
      const prepared = prepareImapMessage(parsed, policy, (id) => known.has(id) || seen.has(id));
      if (prepared.kind === "duplicate") continue;

      // Looked up once per eligible newsletter source, even if its mail is subsequently dropped
      // as empty. This legacy caller alone may use the provider fallback; the pure parser cannot.
      const newsletterSource = prepared.newsletterSourceToCheck;
      if (newsletterSource && !checkedUnsubscribeSources.has(newsletterSource)) {
        checkedUnsubscribeSources.add(newsletterSource);
        const unsubscribeUrl = await findUnsubscribeLink(parsed);
        await withPipelineUser(user, (tx) => tx
          .insert(sourceQuality)
          .values({ userId: user, sourceName: newsletterSource, unsubscribeUrl, unsubscribeCheckedAt: new Date().toISOString() })
          .onConflictDoUpdate({
            target: [sourceQuality.userId, sourceQuality.sourceName],
            set: { unsubscribeUrl, unsubscribeCheckedAt: new Date().toISOString() },
          }));
      }

      if (prepared.kind === "drop") {
        drops.push({ ...prepared.drop, runDate });
      } else {
        const item = prepared.item;
        if (item.messageId) seen.add(item.messageId);
        items.push({ ...item, runDate, receivedAt: item.receivedAt ?? new Date().toISOString() });
      }
    }

    dropped += drops.length;
    if (drops.length > 0) {
      await withPipelineUser(user, (tx) => tx.insert(ingestDrops).values(drops.map((drop) => ({ ...drop, userId: user }))));
    }
    if (items.length > 0) {
      const inserted = await withPipelineUser(user, (tx) => tx.insert(rawItems).values(items.map((item) => ({ ...item, userId: user })))
        .onConflictDoNothing({ target: [rawItems.userId, rawItems.messageId] }).returning({ id: rawItems.id }));
      stored += inserted.length;
    }
  }

  console.log(
    `[Ingest/IMAP] [${account.user}] Stored ${stored} new items` +
    (dropped > 0 ? `, dropped ${dropped} before storage (see /${runDate}/triage)` : ""),
  );
  return stored;
}
