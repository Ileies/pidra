import type { MailboxKind } from "../config/mailbox-kinds";
import type { NewsletterConfig } from "../config/newsletter-sources";

export interface BulkHeaders {
  listUnsubscribe?: unknown;
  listId?: unknown;
  precedence?: unknown;
}

/**
 * What mailparser makes of the `List-*` headers. It folds them all into one `list` entry
 * (`{ unsubscribe: { url, mail }, id: { name } }`), so `headers.get("list-unsubscribe")` and
 * `headers.get("list-id")` are always undefined; read them through here.
 */
export function listHeaders(headers: Map<string, unknown>): { listUnsubscribe: unknown; listId: unknown; unsubscribeUrl: string | null } {
  const list = headers.get("list");
  const fields = typeof list === "object" && list !== null ? (list as Record<string, unknown>) : {};
  const url = (fields.unsubscribe as { url?: unknown } | undefined)?.url;
  return {
    listUnsubscribe: fields.unsubscribe,
    listId: fields.id,
    unsubscribeUrl: typeof url === "string" && /^https?:\/\//i.test(url) ? url : null,
  };
}

/** True when the headers mark the mail as sent to a list rather than written to one person. */
export function isBulkMail({ listUnsubscribe, listId, precedence }: BulkHeaders): boolean {
  if (listUnsubscribe || listId) return true;
  return typeof precedence === "string" && ["bulk", "list"].includes(precedence.trim().toLowerCase());
}

/** The bare lower-case address of a `Name <addr>` or plain-address From header. */
export function senderAddress(from: string): string {
  return ((from.match(/<([^>]+)>/) ?? [])[1] ?? from).toLowerCase().trim();
}

/** The name a `newsletter_sender_rules` row gives this sender (exact address, then longest matching domain); undefined without a rule. */
function ruledName(from: string, { domains, addresses }: NewsletterConfig): string | undefined {
  const senderEmail = senderAddress(from);
  if (addresses[senderEmail]) return addresses[senderEmail];

  const senderDomain = senderEmail.split("@")[1] ?? "";
  // Specific publication domains win over a generic parent such as substack.com.
  const match = Object.entries(domains)
    .sort((a, b) => b[0].length - a[0].length)
    .find(([domain]) => senderDomain === domain || senderDomain.endsWith("." + domain));
  return match && (match[1] || displayName(from));
}

function displayName(from: string): string {
  return (from.match(/^([^<]+)</) ?? [])[1]?.trim() ?? "";
}

/** Whether the reader named this sender a newsletter on `/settings/newsletters`. */
export function hasSenderRule(from: string, config: NewsletterConfig): boolean {
  return ruledName(from, config) !== undefined;
}

/** What a newsletter from this sender is called: its rule's name, else the sender's display name, else the domain. */
export function newsletterName(from: string, config: NewsletterConfig): string | null {
  const ruled = ruledName(from, config);
  if (ruled !== undefined) return ruled || null;
  return displayName(from).replace(/^["']+|["']+$/g, "").trim() || senderAddress(from).split("@")[1] || null;
}

/**
 * What the headers alone settle about a mail; called at ingest. A `news` mailbox trusts a sender rule or list headers
 * (`bulk`), so a new newsletter works before its rule exists. Everywhere else it takes both: invoices and alerts carry list
 * headers too, and a ruled publication also sends receipts. What stays `personal_email` there is read by the classifier in
 * Phase 2, which moves a newsletter over to the news (`newsletterSourceOf`, src/pipeline/phase2-core.ts).
 */
export function classifyEmail(
  from: string, config: NewsletterConfig, bulk: boolean, mailbox: MailboxKind,
): { sourceType: "newsletter" | "personal_email"; sourceName: string | null } {
  const ruled = hasSenderRule(from, config);
  const newsletter = mailbox === "news" ? ruled || bulk : ruled && bulk;
  return newsletter
    ? { sourceType: "newsletter", sourceName: newsletterName(from, config) }
    : { sourceType: "personal_email", sourceName: senderAddress(from) };
}
