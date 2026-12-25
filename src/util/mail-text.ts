import { squash } from "./text";

/** `raw_content` of a mail is "Subject: ...\nFrom: ...\n\n<body>" (`src/ingest/imap-message.ts`); an SMS has no header. */
export function splitMail(raw: string | null): { subject: string | null; body: string } {
  const text = raw ?? "";
  const subject = text.match(/^Subject: (.*)$/m)?.[1]?.trim() || null;
  const cut = text.indexOf("\n\n");
  return { subject, body: squash(cut >= 0 ? text.slice(cut + 2) : text) };
}
