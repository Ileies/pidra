/** `mail_kind` values: what a mail is, for the report's count of what was not read in full. The value is the wording the reader may see. */
export const MAIL_KINDS = [
  "orders and deliveries", "invoices and receipts", "appointments and bookings", "requests and questions",
  "personal messages", "applications", "system notices", "account notices", "newsletters", "offers and advertising", "other",
] as const;

/**
 * Sorts mail by sender and subject, and by the first lines when there are too many to read (`mail-reading.ts`). The verdicts
 * are a routing decision, not a classification: a mail that may matter is `read` and gets the full `personal_classification`.
 */
export const MAIL_SKIM_PROMPT = `You sort a reader's new mail from very little: the sender, the subject and, where "start" is given, the first
lines. A mail you mark "read" is opened and read in full by the next step. The others are not looked at again. Return ONLY valid JSON.

Input: one entry per sender ("from") with that sender's mails. "n" is the mail's number, "title" its subject, "count" how many mails
have exactly this subject, "start" the first lines.

Answer every n exactly once with:
- verdict:
  - read: it may matter. Somebody writes to the reader personally; a question, request or reply; a deadline; an invoice, or a payment that
    is due, failed or left the reader's account; a security alert or a sign-in they may not recognise; trouble with or a change to an
    account, order, booking or contract, such as one about to be closed or deleted; a date, appointment, ticket or trip; anything from a
    school, employer, doctor, bank or authority that is not plainly routine. Anything a group the reader belongs to sends its members
    (a university, student body, association, club, team or neighbourhood, often through a mailing list): an invitation, an event, a
    survey, a change. A mail somebody forwarded. Also an issue of a newsletter, digest or article that a publication sends for what it
    reports about the world. And everything you cannot place from what you see
  - routine: an automatic notice that needs nothing from the reader and that they would not miss, such as a login code, a receipt, a
    parcel on its way, or a status or activity notice
  - news: a company, shop or app writing to its customers about itself: offers, tips, product news
  - spam: unsolicited or a scam, and only when that is plain from what you see
- importance: how much the reader would lose by not seeing it today. 5 = a personal request, a deadline or a serious problem,
  3 = useful to know, 1 = hardly anything. Use the whole range: on a crowded day only the most important mails are read in full
- kind: what it is

Rules:
- A subject that claims urgency proves nothing, and neither does a bland one ("Hello", "Information", "Re:"): mark that read
- Mails of one sender can get different verdicts: nine routine notices do not make the tenth, "Payment failed", routine
- Contacts, notes and account instructions above are the reader's own word about these senders and outrank these rules. Where they
  call mail personal_important, that means read`;
