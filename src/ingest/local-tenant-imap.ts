// Staged Phase 1 private mail intake. The fixture supplies RFC822 buffers, never a live client.
// Nothing here imports IMAP sockets, account secrets, unsubscribe discovery, RSS, or a provider.
import { and, eq, inArray, sql } from "drizzle-orm";
import { usesDisposableTenantDatabase } from "../db";
import { emailAccounts, imapMailboxCheckpoints, ingestDrops, rawItems, type StepAttemptError } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import { requireTenantId, type TenantId } from "../db/tenant-id";
import { loadTenantNewsletterConfig, type NewsletterConfig } from "../config/newsletter-sources";
import { isUuid } from "../util/ids";
import { isLocalDate } from "../util/time";
import { imapSince } from "./imap-window";
import {
  parseImapMessage, prepareImapMessage, type ImapMessageDrop, type ImapMessageItem, type ParsedImapMessage,
} from "./imap-message";

type FixtureMailbox = Readonly<{ id: string; readSince: (since: Date) => Promise<readonly Buffer[]> }>;
export type FixtureMailOptions = Readonly<{ now: Date; mailboxes: readonly FixtureMailbox[] }>;
type MailResult = { stored: number; dropped: number; successful: number; failures: StepAttemptError[] };
type IdentifiedMail = ImapMessageItem & { messageId: string };

const PARSE_BATCH = 8, WRITE_BATCH = 128;
// Keep this test seam's one snapshot transaction bounded, not a product/mailbox limit.
const FIXTURE_SNAPSHOT_MAX = 2 * WRITE_BATCH;
const syntheticLogin = /^[a-z0-9][a-z0-9+._-]{0,63}@[a-z0-9.-]+\.test$/i;
const noRss = new Set<string>();
const zero = {stored:0,dropped:0,successful:0,failures:[]} as const;

function loadOwnedMailboxes(user: TenantId, ids: string[]) {
  return withPipelineUser(user,(tx) => tx.select({
    id:emailAccounts.id,login:emailAccounts.user,news:emailAccounts.isNewsAccount,ignore:emailAccounts.ignore,
    lastSucceededAt:imapMailboxCheckpoints.lastSucceededAt,
  }).from(emailAccounts)
    .leftJoin(imapMailboxCheckpoints,and(eq(imapMailboxCheckpoints.userId,emailAccounts.userId),
      eq(imapMailboxCheckpoints.mailboxId,emailAccounts.id)))
    .where(and(eq(emailAccounts.userId,user),inArray(emailAccounts.id,ids))));
}
type OwnedMailbox = Awaited<ReturnType<typeof loadOwnedMailboxes>>[number];

async function knownMessageIds(user: TenantId, parsed: readonly ParsedImapMessage[]) {
  const known = new Set<string>();
  const ids = [...new Set(parsed.flatMap((mail) => mail.messageId ? [mail.messageId] : []))];
  for (let i = 0; i < ids.length; i += WRITE_BATCH) {
    const rows = await withPipelineUser(user,(tx) => tx.select({messageId:rawItems.messageId}).from(rawItems)
      .where(and(eq(rawItems.userId,user),inArray(rawItems.messageId,ids.slice(i,i+WRITE_BATCH)))));
    for (const item of rows) if (item.messageId) known.add(item.messageId);
  }
  return known;
}

function commitMailboxSnapshot(
  user: TenantId, day: string, mailbox: OwnedMailbox, now: string,
  items: readonly IdentifiedMail[], drops: readonly ImapMessageDrop[],
) {
  // Stable lock order for conflicting Message-IDs across concurrently processed mailboxes.
  const ordered = [...items].sort((a,b) => a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0);
  return withPipelineUser(user,async (tx) => {
    // Serialize same mailbox/day rewrites without blocking another account's journals or holding
    // the lock during fetch/parse. Use the exact local mailbox row ID, not a recycled login.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"fixture-imap:"+user+":"+day+":"+mailbox.id}, 0))`);
    await tx.delete(ingestDrops).where(and(eq(ingestDrops.userId,user),eq(ingestDrops.runDate,day),
      eq(ingestDrops.accountId,mailbox.id)));
    for (let i = 0; i < drops.length; i += WRITE_BATCH) {
      await tx.insert(ingestDrops).values(drops.slice(i,i+WRITE_BATCH).map((drop) => ({
        ...drop,accountId:mailbox.id,userId:user,runDate:day,
      })));
    }
    let stored = 0;
    for (let i = 0; i < ordered.length; i += WRITE_BATCH) {
      const rows = await tx.insert(rawItems).values(ordered.slice(i,i+WRITE_BATCH).map((item) => ({
        ...item,userId:user,runDate:day,receivedAt:item.receivedAt ?? now,
      }))).onConflictDoNothing({target:[rawItems.userId,rawItems.messageId]}).returning({id:rawItems.id});
      stored += rows.length;
    }
    // Observe the start of this confirmed fetch, not when its processing happened to finish.
    // The insert/update commits with raw items and drops (even for an empty success). A delayed
    // replay may commit after a newer refresh, but cannot move the watermark backward.
    await tx.insert(imapMailboxCheckpoints).values({userId:user,mailboxId:mailbox.id,lastSucceededAt:now})
      .onConflictDoUpdate({
        target:[imapMailboxCheckpoints.userId,imapMailboxCheckpoints.mailboxId],
        set:{lastSucceededAt:sql`greatest(${imapMailboxCheckpoints.lastSucceededAt}, excluded.last_succeeded_at)`},
      });
    return {stored,dropped:drops.length,successful:1,failures:[]};
  });
}

async function ingestMailbox(
  user: TenantId, day: string, mailbox: OwnedMailbox, supplied: FixtureMailbox,
  since: Date, observed: string, newsletterConfig: NewsletterConfig,
): Promise<MailResult> {
  const failed = (reason: string): MailResult => ({
    stored:0,dropped:0,successful:0,failures:[{
      step:"phase1",attempt:1,error:"imap:"+mailbox.login+": "+reason,ts:observed,
    }],
  });
  let buffers: readonly Buffer[];
  try {
    // Copy the timestamp so a test provider can't alter the date used by a sibling mailbox.
    buffers = await supplied.readSince(new Date(since.getTime()));
  } catch {
    return failed("IMAP fixture transport socket unavailable");
  }
  try {
    if (buffers.length > FIXTURE_SNAPSHOT_MAX) throw new Error("Fixture mailbox snapshot is too large");
    const parsed: ParsedImapMessage[] = [];
    for (let i = 0; i < buffers.length; i += PARSE_BATCH) {
      parsed.push(...await Promise.all(buffers.slice(i,i+PARSE_BATCH).map(parseImapMessage)));
    }
    const known = await knownMessageIds(user,parsed);
    const items: IdentifiedMail[] = [], drops: ImapMessageDrop[] = [];
    const policy = {
      accountId:mailbox.login,isNewsAccount:mailbox.news,ignore:mailbox.ignore ?? undefined,newsletterConfig,
      // No RSS stage runs here: a configured but unfetched feed cannot stand in for a private mail.
      rssSourceNames:noRss,
    };
    for (const mail of parsed) {
      const result = prepareImapMessage(mail,policy,(id)=>known.has(id));
      if (result.kind === "drop") drops.push(result.drop);
      if (result.kind !== "item") continue;
      const { messageId } = result.item;
      // This fixture only rehearses an identified source. Do not silently invent or decide a
      // real mailbox deduplication policy for mail without Message-ID.
      if (!messageId) throw new Error("The synthetic message must have a stable Message-ID");
      known.add(messageId);
      items.push({...result.item,messageId});
    }
    return await commitMailboxSnapshot(user,day,mailbox,observed,items,drops);
  } catch {
    // Never return a raw parser, database or transport error quoting the message or its headers.
    return failed("IMAP fixture processing failed");
  }
}

export async function ingestTenantFixtureMail(userId: TenantId, day: string, options: FixtureMailOptions): Promise<MailResult> {
  if (process.env.PIDRA_TENANT_IMAP_FIXTURE !== "1" || !usesDisposableTenantDatabase()) {
    throw new Error("Private IMAP intake requires the disposable database and explicit fixture flag");
  }
  const user = requireTenantId(userId);
  if (!isLocalDate(day) || day.startsWith("0000-")) throw new TypeError("A valid fixture report date is required");
  const now = new Date(options.now.getTime());
  const observed = now.toISOString();
  const supplied = options.mailboxes.map(({id,readSince}) => ({id,readSince}));
  const ids = supplied.map((mailbox) => mailbox.id);
  if (new Set(ids).size !== ids.length || ids.some((id) => !isUuid(id))) {
    throw new TypeError("A distinct synthetic mailbox ID is required for each input");
  }
  if (!ids.length) return {...zero,failures:[]};

  const mailboxes = await loadOwnedMailboxes(user,ids);
  const byId = new Map(mailboxes.map((row) => [row.id,row]));
  if (byId.size !== ids.length || mailboxes.some((row) => !syntheticLogin.test(row.login))) {
    throw new Error("No matching set of owned synthetic mailboxes");
  }
  const newsletterConfig = await loadTenantNewsletterConfig(user);
  // A completed briefing can include an outage, and another mailbox may have fetched more
  // recently. Use only the checkpoint for this exact owned mailbox, still within the old cap.
  // All DB preparations ended above; callbacks and parsing never extend a transaction.
  const outcomes = await Promise.all(supplied.map((suppliedMailbox) => {
    const mailbox = byId.get(suppliedMailbox.id)!;
    const last = mailbox.lastSucceededAt ? new Date(mailbox.lastSucceededAt) : null;
    return ingestMailbox(user,day,mailbox,suppliedMailbox,imapSince(now,last,1),observed,newsletterConfig);
  }));
  return outcomes.reduce<MailResult>((sum,result) => ({
    stored:sum.stored+result.stored,dropped:sum.dropped+result.dropped,successful:sum.successful+result.successful,
    failures:[...sum.failures,...result.failures],
  }),{...zero,failures:[]});
}
