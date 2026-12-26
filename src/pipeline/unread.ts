// What arrived but could not be read by the model, put into the sections by code: a mail, SMS or newsletter must never be
// missing from a briefing in silence, whether one failed or the model answered nothing all morning. Works on a section
// the model wrote and on a fallback alike. Pure; `unread-store.ts` loads the items, `phase5-synthesis.ts` applies this.
import { inlineText } from "../util/text";
import { urgencyFor, type Urgency } from "./report-json";

/** Lines per section before the rest are only counted. */
export const UNREAD_ENTRIES = 50;

export interface UnreadItem {
  sourceType: string;
  /** The failed extraction, which a ref needs to open the original. Null when reading never got to the item. */
  extractionId: string | null;
  /** The address or phone number, or a newsletter's name. */
  sender: string | null;
  contactName: string | null;
  /** The subject or title; for an SMS its text. */
  title: string | null;
  /** The sender is a contact, or an earlier mail of theirs mattered. */
  known: boolean;
  /** It came to a throwaway address, where hardly anything matters: counted, not listed, unless the sender is known. */
  throwaway: boolean;
  receivedAt: string | null;
}

/** A sender as a report written by code names them: the contact's name with the address, never the display name a mail claims. */
export function senderLabel(sender: string | null, contactName: string | null | undefined): string {
  const address = inlineText(sender, 120) || "an unknown sender";
  const name = inlineText(contactName, 80);
  return name ? `${name} (${address})` : address;
}

const HEADINGS: [Urgency, string][] = [["critical", "Critical"], ["high", "High priority"], ["normal", "Normal"], ["mentions", "Mentions"]];
const rankOf = (urgency: Urgency) => HEADINGS.findIndex(([name]) => name === urgency);

/** Adds `block` to the end of an urgency group of Section 2, creating the group in its place when the day has none. */
function intoGroup(body: string, urgency: Urgency, block: string): string {
  const groups = [...body.matchAll(/^###\s+(?!#)(.+?)\s*$/gm)].map((match) => ({ at: match.index, rank: rankOf(urgencyFor(match[1]!)) }));
  const rank = rankOf(urgency);
  const own = groups.findLastIndex((group) => group.rank === rank);
  const next = own >= 0 ? groups[own + 1] : groups.find((group) => group.rank > rank);
  const text = own >= 0 ? block : `### ${HEADINGS[rank]![1]}\n\n${block}`;
  return next ? `${body.slice(0, next.at).trimEnd()}\n\n${text}\n\n${body.slice(next.at)}` : `${body}\n\n${text}`;
}

/** Applies `change` to what the reader sees of a section, leaving the SYSTEM block it may end with alone. */
function amend(section: string, change: (body: string) => string): string {
  const at = section.indexOf("<!--SYSTEM");
  return at < 0 ? change(section.trimEnd()) : `${change(section.slice(0, at).trimEnd())}\n\n${section.slice(at)}`;
}

/** One bullet per distinct line, the first `UNREAD_ENTRIES` of them, and how many items the others stand for. */
function listing(items: UnreadItem[], line: (item: UnreadItem) => string): { bullets: string[]; left: number } {
  const lines = [...Map.groupBy(items, line)];
  return {
    bullets: lines.slice(0, UNREAD_ENTRIES).map(([text, same]) => {
      const refs = same.flatMap((item) => (item.extractionId ? [item.extractionId] : []));
      return `- ${text}${same.length > 1 ? ` (${same.length} times)` : ""}${refs.length > 0 ? ` <!--refs:${refs.join(",")}-->` : ""}`;
    }),
    left: lines.slice(UNREAD_ENTRIES).reduce((total, [, same]) => total + same.length, 0),
  };
}

const counted = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

function mailLine(item: UnreadItem): string {
  const from = senderLabel(item.sender, item.contactName);
  const title = inlineText(item.title, 160);
  if (item.sourceType === "sms") return `**SMS** from ${from}${title ? `: ${title}` : "."}`;
  return `**${title || "Mail"}** from ${from}.`;
}

/**
 * Section 2 with the day's unread mails and SMS in one place, known senders first: under High priority when there is one
 * among them, since nobody can say how urgent it is, else under Normal.
 */
export function withUnreadMails(section2: string, unread: UnreadItem[], runDate: string): string {
  const mails = unread.filter((item) => item.sourceType !== "newsletter");
  if (mails.length === 0) return section2;
  const wanted = mails.filter((item) => item.known || !item.throwaway)
    .sort((a, b) => Number(b.known) - Number(a.known) || (b.receivedAt ?? "").localeCompare(a.receivedAt ?? ""));
  const { bullets, left } = listing(wanted, mailLine);

  const what = counted(mails.length, mails.some((item) => item.sourceType === "sms") ? "message" : "mail");
  const note = `_${what} could not be read today${bullets.length > 0 ? ", so only sender and subject are listed" : ""}._`;
  const throwaway = mails.length - wanted.length;
  const missing = [...(left > 0 ? [`${left} more`] : []), ...(throwaway > 0 ? [`${throwaway} sent to a throwaway address`] : [])];
  const rest = missing.length > 0 ? [`- Not listed here: ${missing.join(" and ")}. [All mails](/${runDate}/triage)`] : [];

  const urgency = wanted.length === 0 ? "mentions" : wanted[0]!.known ? "high" : "normal";
  return amend(section2, (body) => intoGroup(body, urgency, `${note}\n\n${[...bullets, ...rest].join("\n")}`));
}

/** Section 1 with the day's unread newsletters under a heading of their own, by name and title. */
export function withUnreadNewsletters(section1: string, unread: UnreadItem[], runDate: string): string {
  const letters = unread.filter((item) => item.sourceType === "newsletter");
  if (letters.length === 0) return section1;
  const { bullets, left } = listing(letters, (item) => {
    const title = inlineText(item.title, 200);
    return `**${inlineText(item.sender, 120) || "Newsletter"}**${title ? `: ${title}` : ""}`;
  });
  const rest = left > 0 ? [`- Not listed here: ${left} more. [All of them](/${runDate}/triage)`] : [];
  const note = `_${counted(letters.length, "newsletter")} could not be read today, so only the titles are listed._`;
  return amend(section1, (body) => `${body}\n\n### Not read today\n\n${note}\n\n${[...bullets, ...rest].join("\n")}`);
}
