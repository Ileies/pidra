import { HttpError } from "../util/errors";
import { contextCorrections, contacts } from "../db/schema";
import { and, desc, eq, sql } from "drizzle-orm";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";

/**
 * The only writer of `context_corrections`: the correction layer over the harvested long-term context
 * (harvested-context immutability, docs/architecture-rules.md). The context document is never
 * rewritten; corrections are injected beside it (`formatForPrompt`) and the prompts say they win.
 * Exception: `contacts` rows are read directly by Section 2, so a correction field-merges into the
 * row, snapshots it into `previous_state` and sets `locked` (re-seeds skip locked rows). Keep rules
 * and background on named things are notes (src/notes/store.ts), not covered here.
 * Callers: the revise_context / revert_context_revision / remove_context_item / add_contact skills.
 * Throws `CorrectionError` (HttpError; 409 for revert state conflicts).
 * Rows with `target_kind = 'entity'` predate the removal of the entities table: they still read as
 * statements (`listActiveCorrections`) and a revert only retires them, there is no row to restore.
 */

export const TARGET_KINDS = ["document", "contact"] as const;
export const OPERATIONS = ["amend", "complement", "retract"] as const;

export type TargetKind = (typeof TARGET_KINDS)[number];
export type Operation = (typeof OPERATIONS)[number];

export interface CorrectionInput {
  targetKind: TargetKind;
  targetKey: string;
  operation: Operation;
  statement: string;
  supersedesText?: string | null;
  rationale?: string | null;
  /** Field-level merge for structured targets, e.g. `{ relationship: "girlfriend" }`. */
  fields?: Record<string, unknown> | null;
  /**
   * Take the contact out of use (set `removed_at`). Never a delete: the row stays, locked, with its
   * pre-removal state on the correction so a revert puts it back.
   */
  remove?: boolean;
  source?: string;
  conversationId?: string | null;
}

export interface ActiveCorrection {
  id: string;
  targetKind: string;
  targetKey: string;
  operation: string;
  statement: string;
  supersedesText: string | null;
  createdAt: string | null;
}

export class CorrectionError extends HttpError {}

type Fields = Record<string, unknown>;

/** What a merge did to a structured row: the pre-merge row for a revert (null if nothing changed) and what to tell the caller. */
interface MergeResult {
  previousState: Fields | null;
  applied: string;
}

/** What differs from the current row, or null when the correction would change nothing. */
function noChange(kind: string, patch: Fields): MergeResult | null {
  return Object.keys(patch).length === 0
    ? { previousState: null, applied: `recorded as a statement, but no ${kind} field was given that differs, so the ${kind} itself is unchanged. If it should say this too, call again with the fields` }
    : null;
}

/**
 * Per structured kind: which columns a correction may merge (anything else is rejected rather than
 * ignored), how a merge or removal reaches the row, and how a revert puts it back.
 */
const ROW_KINDS = {
  contact: {
    mergeable: ["name", "relationship", "priority", "contextNotes"],

    merge: (user: TenantId, key: string, candidate: Fields, remove: boolean): Promise<MergeResult> => withPipelineUser(user, async (tx) => {
      const mine = and(eq(contacts.userId, user), eq(contacts.identifier, key));
      const [row] = await tx.select().from(contacts).where(mine).limit(1);
      if (!row) throw new CorrectionError(`no contact with identifier "${key}"`);
      if (remove) {
        if (row.removedAt) throw new CorrectionError(`contact ${key} is already removed`);
        await tx.update(contacts).set({ removedAt: sql`now()`, locked: true, updatedAt: sql`now()` }).where(mine);
        return { previousState: row as Fields, applied: `removed contact ${key} (the row is kept, locked, and comes back if this correction is reverted)` };
      }
      if (row.removedAt) throw new CorrectionError(`contact ${key} was removed; revert that removal before editing it`);
      const patch = diffFromRow(candidate, row as Fields);
      const none = noChange("contact", patch);
      if (none) return none;
      await tx.update(contacts).set({ ...patch, locked: true, updatedAt: sql`now()` }).where(mine);
      return { previousState: row as Fields, applied: `updated contact ${key}: ${Object.keys(patch).join(", ")} (row locked against re-seed)` };
    }),

    restore: (user: TenantId, prev: Fields, key: string): Promise<string> => withPipelineUser(user, async (tx) => {
      const mine = and(eq(contacts.userId, user), eq(contacts.identifier, key));
      if (prev.__created === true) {
        // Added by `addContact`: there is no earlier row to restore, so it is taken out of use again.
        await tx.update(contacts).set({ removedAt: sql`now()`, updatedAt: sql`now()` }).where(mine);
        return `, contact ${key} removed again`;
      }
      await tx
        .update(contacts)
        .set({
          name: (prev.name as string) ?? null,
          relationship: (prev.relationship as string) ?? null,
          priority: (prev.priority as string) ?? null,
          contextNotes: (prev.contextNotes as string) ?? null,
          removedAt: (prev.removedAt as string) ?? null,
          locked: (prev.locked as boolean) ?? false,
          updatedAt: sql`now()`,
        })
        .where(mine);
      return `, contact ${key} restored`;
    }),
  },

};

type RowKind = keyof typeof ROW_KINDS;

const insertCorrection = async (user: TenantId, values: Omit<typeof contextCorrections.$inferInsert, "userId">): Promise<string> => {
  const [row] = await withPipelineUser(user, (tx) => tx.insert(contextCorrections).values({ ...values, userId: user }).returning({ id: contextCorrections.id }));
  return row.id;
};

const correctionColumns = {
  id: contextCorrections.id,
  targetKind: contextCorrections.targetKind,
  targetKey: contextCorrections.targetKey,
  operation: contextCorrections.operation,
  statement: contextCorrections.statement,
  supersedesText: contextCorrections.supersedesText,
  createdAt: contextCorrections.createdAt,
};

/** The correction layer is private even when two users edit the same document section or contact. */
export async function listActiveCorrections(user: TenantId): Promise<ActiveCorrection[]> {
  return withPipelineUser(user, (tx) => tx.select(correctionColumns).from(contextCorrections)
    .where(and(eq(contextCorrections.userId, user), eq(contextCorrections.status, "active")))
    .orderBy(desc(contextCorrections.createdAt)));
}

export { formatForPrompt } from "./correction-prompt";

export async function recordCorrection(user: TenantId, input: CorrectionInput): Promise<{ id: string; applied: string }> {
  const statement = input.statement.trim();
  if (!statement) throw new CorrectionError("statement is required");
  if (!TARGET_KINDS.includes(input.targetKind)) {
    throw new CorrectionError(`target_kind must be one of ${TARGET_KINDS.join(", ")}`);
  }
  if (!OPERATIONS.includes(input.operation)) {
    throw new CorrectionError(`operation must be one of ${OPERATIONS.join(", ")}`);
  }
  const targetKey = input.targetKey.trim();
  if (!targetKey) throw new CorrectionError("target_key is required");

  // The row merge runs first: if the target does not exist, nothing should be recorded.
  let previousState: Record<string, unknown> | null = null;
  let applied = "recorded as a correction over the harvested context";

  if (input.targetKind === "contact") {
    const merge = await mergeStructuredRow(user, input.targetKind, targetKey, input.fields ?? null, input.remove ?? false);
    previousState = merge.previousState;
    applied = merge.applied;
  }

  const id = await insertCorrection(user, {
    targetKind: input.targetKind,
    targetKey,
    operation: input.operation,
    statement,
    supersedesText: input.supersedesText?.trim() || null,
    rationale: input.rationale?.trim() || null,
    previousState,
    source: input.source ?? "chat",
    conversationId: input.conversationId ?? null,
  });
  return { id, applied };
}

/** Only the fields that actually differ from the current row belong in a merge patch. */
function diffFromRow(candidate: Record<string, unknown>, row: Record<string, unknown>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(candidate)) {
    if (row[k] !== v) patch[k] = v;
  }
  return patch;
}

function mergeStructuredRow(user: TenantId, kind: RowKind, key: string, fields: Fields | null, remove: boolean): Promise<MergeResult> {
  const { mergeable, merge } = ROW_KINDS[kind];
  const candidate: Fields = {};

  for (const [k, v] of Object.entries(fields ?? {})) {
    if (!mergeable.includes(k)) {
      throw new CorrectionError(`field "${k}" cannot be corrected on a ${kind}; allowed: ${mergeable.join(", ")}`);
    }
    if (v !== null && v !== undefined && String(v).trim() !== "") candidate[k] = v;
  }

  return merge(user, key, candidate, remove);
}

const EMAIL_SHAPED = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

/** The previous state of a contact that did not exist before the correction. */
const CREATED_MARKER = { __created: true };

export interface NewContact {
  identifier: string;
  name?: string | null;
  relationship?: string | null;
  priority?: string | null;
  contextNotes?: string | null;
  rationale?: string | null;
  source?: string;
  conversationId?: string | null;
}

/**
 * Adds a sender the directory does not have, or brings back one that was removed. It is a
 * `complement` correction like any other, so the log shows who added it and a revert takes it out
 * again (as a removal: the row stays).
 */
export async function addContact(user: TenantId, input: NewContact): Promise<{ id: string; applied: string }> {
  const identifier = input.identifier.trim().toLowerCase();
  if (!EMAIL_SHAPED.test(identifier)) throw new CorrectionError(`"${input.identifier}" is not an email address; contacts are an email sender directory`);
  const priority = input.priority?.trim() || "normal";
  if (!["critical", "high", "normal", "low"].includes(priority)) throw new CorrectionError("priority must be critical, high, normal or low");

  const values = {
    name: input.name?.trim() || null,
    relationship: input.relationship?.trim() || null,
    priority,
    contextNotes: input.contextNotes?.trim() || null,
  };

  const described = [values.name, values.relationship].filter(Boolean).join(", ");
  return withPipelineUser(user, async (tx) => {
    const [existing] = await tx.select().from(contacts)
      .where(and(eq(contacts.userId, user), eq(contacts.identifier, identifier))).limit(1);
    let previousState: Record<string, unknown>;
    let applied: string;

    if (existing && !existing.removedAt) {
      throw new CorrectionError(`contact ${identifier} already exists; use revise_context to change it`);
    } else if (existing) {
      previousState = existing as Record<string, unknown>;
      await tx
        .update(contacts)
        .set({ ...values, removedAt: null, locked: true, updatedAt: sql`now()` })
        .where(and(eq(contacts.userId, user), eq(contacts.identifier, identifier)));
      applied = `restored previously removed contact ${identifier}`;
    } else {
      previousState = CREATED_MARKER;
      await tx.insert(contacts).values({ userId: user, identifier, ...values, locked: true });
      applied = `added contact ${identifier} (locked against re-seed)`;
    }

    const [row] = await tx.insert(contextCorrections).values({
      userId: user,
      targetKind: "contact",
      targetKey: identifier,
      operation: "complement",
      statement: `${identifier} is ${described || "a known contact"}.`,
      rationale: input.rationale?.trim() || null,
      previousState,
      source: input.source ?? "chat",
      conversationId: input.conversationId ?? null,
    }).returning({ id: contextCorrections.id });
    return { id: row.id, applied };
  });
}

/**
 * Reverting flips the status and puts the structured row back exactly as it was. The correction
 * row itself stays - a reverted correction is still part of the record.
 */
export async function revertCorrection(user: TenantId, id: string): Promise<string> {
  const [row] = await withPipelineUser(user, (tx) => tx.select().from(contextCorrections)
    .where(and(eq(contextCorrections.userId, user), eq(contextCorrections.id, id))).limit(1));
  if (!row) throw new CorrectionError(`no correction with id ${id}`, 409);
  if (row.status !== "active") throw new CorrectionError(`correction ${id} is already ${row.status}`, 409);

  const prev = row.previousState;
  const restored = prev && row.targetKind in ROW_KINDS ? await ROW_KINDS[row.targetKind as RowKind].restore(user, prev, row.targetKey) : "";

  await withPipelineUser(user, (tx) => tx
    .update(contextCorrections)
    .set({ status: "reverted", revertedAt: sql`now()` })
    .where(and(eq(contextCorrections.userId, user), eq(contextCorrections.id, id), eq(contextCorrections.status, "active"))));

  return `Correction ${id} reverted${restored}.`;
}
