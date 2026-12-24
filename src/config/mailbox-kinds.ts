// What a mailbox is used for (`email_accounts.kind`), set per account on /settings/email-accounts. Pure: the dashboard imports it too.
// The kind sets how mail to a person is judged. It never makes news less important: a newsletter is read as news in every
// mailbox except that a throwaway one needs a sender rule for it (docs/newsletter-sources.md).

export const MAILBOX_KINDS = ["personal", "work", "news", "spam"] as const;
export type MailboxKind = (typeof MAILBOX_KINDS)[number];

export const DEFAULT_MAILBOX_KIND: MailboxKind = "personal";

export function isMailboxKind(value: unknown): value is MailboxKind {
  return MAILBOX_KINDS.some((kind) => kind === value);
}

/** Whether the Context Builder learns about the reader from this mailbox. */
export function describesTheReader(kind: MailboxKind): boolean {
  return kind === "personal" || kind === "work";
}

/** What the mail classifier is told about the mailbox; null where its prompt already describes the case. */
export const MAILBOX_PROMPT: Record<MailboxKind, string | null> = {
  personal: null,
  work: "This is the reader's work account. Mail from colleagues, clients, partners and suppliers about ongoing work is "
    + "personal_important. Unasked-for sales, recruiting and partnership outreach is spam, however personally it is worded.",
  news: "This account is mainly used to subscribe to newsletters.",
  spam: "This is a throwaway address the reader gives to sites they do not trust. Expect spam and phishing: a sender claiming "
    + "urgency is no evidence of it. Use urgency high or critical only when the reader would really lose something by not "
    + "acting, such as a purchase, a booking or access to an account they use.",
};
