/**
 * The one read path for notes that go into a model call or a search query. Each pipeline stage names
 * itself (`NoteStep`) and gets the live notes its scopes, `steps` and (when it has an item) `applies_to`
 * reach; no stage queries `notes` on its own.
 * Invariant (docs/architecture-rules.md): deleted, expired and not-yet-active notes never come back, and
 * a note is live from `active_from` through its expiry day. `selectNotes` records what it returned in
 * `note_loads` (`loads.ts`); a stage that filters per item itself records its own. Per-stage caps and character limits stay with
 * the caller. Matching is plain case-insensitive substring: no embeddings in the pipeline.
 */
import { and, asc, eq, gte, inArray, isNull, lte, notLike, or, sql, type SQL } from "drizzle-orm";
import { db, notes } from "../db";
import { recordLoads, recordTenantLoads } from "./loads";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { isTargeted } from "./narrowness";
import { NOTE_STEPS, PROPOSAL_PREFIX, STEP_SCOPES, type NoteStep, type NoteTargets } from "./steps";
import type { Note } from "./store";

import { notesForItem, matchesItem, type NoteItem } from "./match";

export { isTargeted, matchesItem, notesForItem, NOTE_STEPS, PROPOSAL_PREFIX, type NoteStep, type NoteTargets, type NoteItem };

/** SQL condition: `step` can read the note, by scope, `steps` and the proposal exclusion. Says nothing about dates, deletion or targets. */
export function reachesStep(step: NoteStep): SQL {
  return and(
    inArray(notes.scope, [...STEP_SCOPES[step]]),
    or(eq(sql`cardinality(${notes.steps})`, 0), sql`${step} = any(${notes.steps})`),
    notLike(notes.content, `${PROPOSAL_PREFIX}%`),
  )!;
}

function liveForStep(step: NoteStep, date: string) {
  return and(
    reachesStep(step),
    isNull(notes.deletedAt),
    or(isNull(notes.activeFrom), lte(notes.activeFrom, date)),
    or(isNull(notes.expiresAt), gte(notes.expiresAt, date)),
  );
}

/** The notes of a stage that are live on this date, oldest first (id breaks ties). */
export async function selectStepNotes(step: NoteStep, runDate: string): Promise<Note[]> {
  return db.select().from(notes).where(liveForStep(step, runDate)).orderBy(asc(notes.createdAt), asc(notes.id));
}

/** The same reaching/expiry rules, but strictly owned by the account passed by the trusted caller. */
export async function selectTenantStepNotes(user: TenantId, step: NoteStep, runDate: string): Promise<Note[]> {
  return withPipelineUser(user, (tx) => tx.select().from(notes)
    .where(and(eq(notes.userId, user), liveForStep(step, runDate)))
    .orderBy(asc(notes.createdAt), asc(notes.id)));
}

export async function selectTenantNotes(user: TenantId, step: NoteStep, runDate: string, item?: NoteItem): Promise<Note[]> {
  const matching = notesForItem(await selectTenantStepNotes(user, step, runDate), item);
  await recordTenantLoads(user, step, runDate, matching);
  return matching;
}

/** How many matched targeted notes a stage that sees many items at once takes, oldest first. */
export const MAX_ITEM_NOTES = 15;

/**
 * Notes for a stage that reads many items in one call (Section 1): every untargeted note, then each
 * targeted one that matches at least one of `items`, capped at `MAX_ITEM_NOTES` (oldest first). A
 * targeted note matching no item stays out and is not recorded as loaded.
 */
export async function selectNotesForItems(step: NoteStep, runDate: string, items: NoteItem[]): Promise<Note[]> {
  const rows = await selectStepNotes(step, runDate);
  const untargeted = rows.filter((n) => !isTargeted(n.appliesTo));
  const matched = rows
    .filter((n) => isTargeted(n.appliesTo) && items.some((item) => matchesItem(n.appliesTo, item)))
    .slice(0, MAX_ITEM_NOTES);
  const used = [...untargeted, ...matched];
  await recordLoads(step, runDate, used);
  return used;
}

/** Live notes for `step` on `runDate`. Pass the `item` the stage is about to process; a stage with no single item (Section 2, news, reconcile) passes none and so never loads targeted notes; Section 1 uses `selectNotesForItems`. */
export async function selectNotes(step: NoteStep, runDate: string, item?: NoteItem): Promise<Note[]> {
  const rows = notesForItem(await selectStepNotes(step, runDate), item);
  await recordLoads(step, runDate, rows);
  return rows;
}
