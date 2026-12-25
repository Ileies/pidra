// What the mail prompts of Phase 2 are told about senders: the contact directory and the reader's own notes. One per
// run; shared by the full classification (phase2-core.ts) and the skim (mail-reading.ts). Pure.
import type { ClassificationContext } from "../ai/prompts/extraction";
import { notesForItem, type NoteItem } from "../notes/match";
import type { Note } from "../notes/store";
import { squash } from "../util/text";

/** Recent notes cost tokens on every personal/sms item in a run; cap rather than send the archive. */
const MAX_CLASSIFICATION_NOTES = 30;
const NOTE_CHARS = 400;
/** The whole directory goes out on every personal/sms item; cap each entry's notes, not just the count. */
const CONTACT_NOTE_CHARS = 300;

/** The run-wide part of the classification context; the notes stay unfiltered until an item picks the ones that apply to it. */
export interface RunClassificationContext {
  knownContacts: ClassificationContext["knownContacts"];
  noteRows: Note[];
  /** Ids of the notes that went into at least one classification prompt this run; flushed to `note_loads` once. */
  usedNoteIds: Set<string>;
}

export function runClassificationContext(knownContacts: ClassificationContext["knownContacts"], noteRows: Note[]): RunClassificationContext {
  return {
    knownContacts: knownContacts.map((contact) => ({
      ...contact,
      contextNotes: contact.contextNotes ? squash(contact.contextNotes, CONTACT_NOTE_CHARS) : null,
    })),
    noteRows,
    usedNoteIds: new Set(),
  };
}

/**
 * The notes that apply to any of `items`, the newest `MAX_CLASSIFICATION_NOTES` of them (relevance filters first, recency
 * only trims what is left), with the directory, or only its entries for `senders` when given.
 */
export function classificationContextFor(ctx: RunClassificationContext, items: NoteItem[], senders?: ReadonlySet<string>): ClassificationContext {
  const applicable = new Set(items.flatMap((item) => notesForItem(ctx.noteRows, item)));
  // `selectStepNotes` is oldest first; the cap keeps the newest.
  const used = ctx.noteRows.filter((note) => applicable.has(note)).reverse().slice(0, MAX_CLASSIFICATION_NOTES);
  for (const note of used) ctx.usedNoteIds.add(note.id);
  return {
    knownContacts: senders ? ctx.knownContacts.filter((contact) => senders.has(contact.identifier.toLowerCase())) : ctx.knownContacts,
    notes: used.map((note) => squash(note.content, NOTE_CHARS)),
  };
}
