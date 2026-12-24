// Reused by both the original IMAP adapter and the disposable private-ingest fixture. No
// database, sockets, installed account settings, clock, logging or provider imports.
import { simpleParser, type ParsedMail } from "mailparser";
import type { MailboxKind } from "../config/mailbox-kinds";
import type { NewsletterConfig } from "../config/newsletter-sources";
import { cleanEmailContent } from "./html";
import { classifyEmail, isBulkMail, listHeaders, senderAddress } from "./sources";

export type ParsedImapMessage = ParsedMail;

export interface ImapMessagePolicy {
  /** Existing raw-mail account reference: the configured IMAP login, not a tenant identifier. */
  accountId: string;
  mailboxKind: MailboxKind;
  ignore?: readonly string[];
  newsletterConfig: NewsletterConfig;
  rssSourceNames: ReadonlySet<string>;
}

type EmailSourceType = "newsletter" | "personal_email";
export type ImapDropReason = "substack_system" | "ignored_sender" | "covered_by_rss" | "empty_content";

export interface ImapMessageItem {
  accountId: string;
  messageId: string | null;
  sourceType: EmailSourceType;
  sourceName: string;
  rawContent: string;
  /** Null if there is no mail date. The owning caller supplies its own observation clock. */
  receivedAt: string | null;
}

export interface ImapMessageDrop {
  accountId: string;
  messageId: string | null;
  sourceType: EmailSourceType | null;
  sourceName: string | null;
  subject: string | null;
  sender: string | null;
  receivedAt: string | null;
  reason: ImapDropReason;
}

export type PreparedImapMessage =
  | { kind: "duplicate" }
  | { kind: "item"; item: ImapMessageItem; newsletterSourceToCheck: string | null }
  | { kind: "drop"; drop: ImapMessageDrop; newsletterSourceToCheck: string | null };

export function parseImapMessage(raw: Buffer): Promise<ParsedImapMessage> {
  return simpleParser(raw);
}

/**
 * Compute one IMAP outcome from data already retrieved by the caller. Known message IDs are
 * local to the supplied mailbox/run scope; this function never writes to the seen set.
 * The source marker is only a signal for the original adapter's optional unsubscribe lookup.
 */
export function prepareImapMessage(
  parsed: ParsedImapMessage, policy: ImapMessagePolicy, isDuplicate?: (messageId: string) => boolean,
): PreparedImapMessage {
  const { accountId, ignore, mailboxKind, newsletterConfig, rssSourceNames } = policy;
  const messageId = parsed.messageId ?? null;
  const from = parsed.from?.text ?? "";
  const subject = parsed.subject ?? "";
  const senderEmail = senderAddress(from);

  const drop = (reason: ImapDropReason, sourceType: EmailSourceType | null = null, sourceName: string | null = null,
    newsletterSourceToCheck: string | null = null): PreparedImapMessage => ({
    kind: "drop",
    drop: { accountId, messageId, sourceType, sourceName, subject: subject || null, sender: from || null,
      receivedAt: parsed.date?.toISOString() ?? null, reason },
    newsletterSourceToCheck,
  });

  if (senderEmail === "no-reply@substack.com" || senderEmail === "notifications@substack.com") {
    return drop("substack_system");
  }
  if (ignore?.some((address) => address.toLowerCase() === senderEmail)) return drop("ignored_sender");
  if (messageId && isDuplicate?.(messageId)) return { kind: "duplicate" };

  const bulk = isBulkMail({ ...listHeaders(parsed.headers), precedence: parsed.headers.get("precedence") });
  const { sourceType, sourceName } = classifyEmail(from, newsletterConfig, bulk, mailboxKind);

  if (sourceType === "newsletter" && sourceName && rssSourceNames.has(sourceName)) {
    return drop("covered_by_rss", sourceType, sourceName);
  }

  const newsletterSourceToCheck = sourceType === "newsletter" ? sourceName : null;
  const content = cleanEmailContent(parsed.html || undefined, parsed.text || undefined);
  if (!content) return drop("empty_content", sourceType, sourceName, newsletterSourceToCheck);

  return {
    kind: "item",
    item: {
      accountId, messageId, sourceType, sourceName: sourceName ?? (parsed.from?.value[0]?.name ?? from),
      rawContent: `Subject: ${subject}\nFrom: ${from}\n\n${content}`,
      receivedAt: parsed.date?.toISOString() ?? null,
    },
    newsletterSourceToCheck,
  };
}
