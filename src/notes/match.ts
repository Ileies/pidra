// Pure note-target matching, shared by the legacy selector and the local per-account extractor.
import { isTargeted } from "./narrowness";
import type { NoteTargets } from "./steps";
import type { Note } from "./store";
import type { ExtractedJson } from "../db/schema";

/** What one stage input offers for `applies_to` matching. Items without a sender (calendar, tasks) leave `sender` out, so a `senders` target never matches them. */
export interface NoteItem {
  sender?: string | null;
  text?: string | null;
  entities?: string[];
  /** The reader's mailbox a mail arrived in; absent for everything that is not mail. */
  mailbox?: string | null;
}

/** A newsletter claim as Section 1 matches notes against it: its source, its wording and the names it carries. */
export function claimItem(source: string | null, json: ExtractedJson | null): NoteItem {
  const entities = Array.isArray(json?.entities) ? json.entities.filter((name) => typeof name === "string") : [];
  return { sender: source, text: [json?.headline, json?.key_claim, ...entities].filter(Boolean).join("\n"), entities };
}

const clean = (list: string[] | undefined) => (list ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean);

/** An untargeted note matches every item. A targeted one needs every key it sets to match; without an item it never matches. */
export function matchesItem(targets: NoteTargets | null | undefined, item?: NoteItem): boolean {
  if (!isTargeted(targets)) return true;
  if (!item) return false;

  const sender = (item.sender ?? "").toLowerCase();
  const text = (item.text ?? "").toLowerCase();
  const entities = (item.entities ?? []).map((e) => e.toLowerCase());

  const senders = clean(targets?.senders);
  const wantedEntities = clean(targets?.entities);
  const keywords = clean(targets?.keywords);
  const mailboxes = clean(targets?.mailboxes);
  const mailbox = (item.mailbox ?? "").toLowerCase();
  return (
    (senders.length === 0 || senders.some((s) => sender.includes(s))) &&
    (wantedEntities.length === 0 || wantedEntities.some((e) => text.includes(e) || entities.some((x) => x.includes(e)))) &&
    (keywords.length === 0 || keywords.some((k) => text.includes(k))) &&
    (mailboxes.length === 0 || mailboxes.some((m) => mailbox.includes(m)))
  );
}

/** `rows` narrowed to the ones that apply to `item`; with no item, targeted notes drop out. */
export function notesForItem(rows: Note[], item?: NoteItem): Note[] {
  return rows.filter((n) => matchesItem(n.appliesTo, item));
}
