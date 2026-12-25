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

/**
 * Mails downloaded, parsed and stored together. They come whole, attachments included, so this is what keeps a
 * mailbox with thousands of new mails from filling the server's memory.
 */
const BATCH = 8;

/** Settles with `work`, or rejects when the connection closes first: node-imap never answers a request on a lost connection. */
function whileConnected<T>(imap: Imap, work: (resolve: (value: T) => void, reject: (err: Error) => void) => void): Promise<T> {
  let lost: () => void;
  return new Promise<T>((resolve, reject) => {
    lost = () => reject(new Error("The mail server closed the connection"));
    if (imap.state === "disconnected") return lost();
    imap.once("close", lost);
    work(resolve, reject);
  }).finally(() => imap.removeListener("close", lost));
}

const searchSince = (imap: Imap, folder: string, since: Date) => whileConnected<number[]>(imap, (resolve, reject) => {
  imap.openBox(folder, true, (err) => {
    if (err) return reject(err);
    imap.search([["SINCE", since]], (err, uids) => (err ? reject(err) : resolve(uids)));
  });
});

const fetchMessages = (imap: Imap, uids: number[]) => whileConnected<Buffer[]>(imap, (resolve, reject) => {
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

/**
 * Phase 1 IMAP ingest for one account: fetches mail since `since` into `raw_items` (`message_id`
 * dedupes) and logs discarded mails to `ingest_drops`. `since` is `imapSinceForRun` (last completed
 * run, 1 to 3 days back); omitted, it is `IMAP_LOOKBACK_DAYS` (default 1) before now. ./sources.ts decides
 * newsletter vs personal; the first mail of each newsletter source also
 * fills `source_quality.unsubscribe_url`. `checkedUnsubscribeSources` is shared across accounts and
 * mutated. Returns how many items were stored. Connection errors throw, and keep the batches stored before them.
 * Every write is its own short scoped unit for `user`; the mailbox fetch and the unsubscribe fallback run with no DB
 * connection held.
 */
export async function ingestImapAccount(user: TenantId, account: EmailAccount, runDate: string, newsletterConfig: NewsletterConfig, rssSourceNames: Set<string>, checkedUnsubscribeSources: Set<string>, sinceOverride?: Date): Promise<number> {
  console.log(`[Ingest/IMAP] [${account.user}] Connecting to ${account.host}...`);

  const imap = await openImap(account);
  const since = sinceOverride ?? imapSince(new Date(), null, parseInt(process.env.IMAP_LOOKBACK_DAYS ?? "1"));

  // The socket closes right after an error, which is what `whileConnected` reports; unheard, the event would end the process.
  imap.on("error", (err: Error) => console.error(`[Ingest/IMAP] [${account.user}] Connection error: ${err.message}`));
  try {
    const uids = await searchSince(imap, account.folder ?? "INBOX", since);
    console.log(`[Ingest/IMAP] [${account.user}] Found ${uids.length} messages`);
    return await storeMessages(user, account, imap, uids, runDate, { newsletterConfig, rssSourceNames, checkedUnsubscribeSources });
  } finally {
    imap.end();
  }
}

interface IngestPolicy {
  newsletterConfig: NewsletterConfig;
  rssSourceNames: Set<string>;
  checkedUnsubscribeSources: Set<string>;
}

async function storeMessages(
  user: TenantId, account: EmailAccount, imap: Imap, uids: number[], runDate: string,
  { newsletterConfig, rssSourceNames, checkedUnsubscribeSources }: IngestPolicy,
): Promise<number> {
  // This account's drops for this date are rewritten, not appended to: Phase 1 is wrapped in
  // `withRetry`, and three attempts must not read as three times the mail.
  await withPipelineUser(user, (tx) => tx.delete(ingestDrops)
    .where(and(eq(ingestDrops.userId, user), eq(ingestDrops.runDate, runDate), eq(ingestDrops.accountId, account.user))));

  let stored = 0;
  let dropped = 0;
  const seen = new Set<string>();
  const policy = { accountId: account.user, ignore: account.ignore, mailboxKind: account.kind, newsletterConfig, rssSourceNames };

  for (let start = 0; start < uids.length; start += BATCH) {
    const batch = await Promise.all((await fetchMessages(imap, uids.slice(start, start + BATCH))).map(parseImapMessage));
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
