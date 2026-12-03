// Pure note-target matching, shared by the legacy selector and the local per-account extractor.
import { isTargeted } from "./narrowness";
import type { NoteTargets } from "./steps";
import type { Note } from "./store";

/** What one stage input offers for `applies_to` matching. Items without a sender (calendar, tasks) leave `sender` out, so a `senders` target never matches them. */
export interface NoteItem {
  sender?: string | null;
  text?: string | null;
  entities?: string[];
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
  return (
    (senders.length === 0 || senders.some((s) => sender.includes(s))) &&
    (wantedEntities.length === 0 || wantedEntities.some((e) => text.includes(e) || entities.some((x) => x.includes(e)))) &&
    (keywords.length === 0 || keywords.some((k) => text.includes(k)))
  );
}

/** `rows` narrowed to the ones that apply to `item`; with no item, targeted notes drop out. */
export function notesForItem(rows: Note[], item?: NoteItem): Note[] {
  return rows.filter((n) => matchesItem(n.appliesTo, item));
}
