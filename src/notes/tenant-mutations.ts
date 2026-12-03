// The same note contract as the legacy store, but every read, row lock and revision names its owner.
import { and, eq, sql, type SQL } from "drizzle-orm";
import { notes, noteRevisions } from "../db/schema";
import { type TenantId } from "../db/tenant-id";
import { withPipelineUser, type TenantTransaction } from "../db/tenant";
import { NoteError } from "./errors";
import { assertNoteUuid, newNoteFields, prepareNoteEdit, previousTargeting, type Actor, type Note, type NoteWrite } from "./store";

/** An older DB must not turn a client-chosen ID into a cross-account existence check. */
async function requireAccountNoteKey(tx: TenantTransaction): Promise<void> {
  const [contract] = await tx.execute<{ active: boolean }>(sql`
    SELECT relation.relrowsecurity AND relation.relforcerowsecurity AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint key
      WHERE key.conrelid = relation.oid AND key.contype = 'p'
        AND key.conkey = ARRAY[owner.attnum, identifier.attnum]
    ) AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_index i
      WHERE i.indrelid = relation.oid AND i.indisunique
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.unnest(i.indkey) WITH ORDINALITY AS field(attnum,position)
          WHERE field.position <= i.indnkeyatts AND field.attnum = owner.attnum
        )
    ) AS active
    FROM pg_catalog.pg_class relation
    JOIN pg_catalog.pg_attribute owner ON owner.attrelid = relation.oid AND owner.attname = 'user_id'
    JOIN pg_catalog.pg_attribute identifier ON identifier.attrelid = relation.oid AND identifier.attname = 'id'
    WHERE relation.oid = 'public.notes'::regclass
  `);
  if (contract?.active !== true) throw new Error("Account-scoped note IDs unavailable");
}

export async function createTenantNote(user: TenantId, input: NoteWrite & { content: string; id?: string }, actor: Actor): Promise<Note> {
  const values = newNoteFields(input, actor);
  return withPipelineUser(user, async (tx) => {
    if (values.id !== undefined) {
      // Compatible with ordinary reads/writes; blocks table contract DDL until the insert commits.
      // No application row is inspected by the metadata check itself.
      await tx.execute(sql`LOCK TABLE public.notes IN ROW EXCLUSIVE MODE`);
      await requireAccountNoteKey(tx);
    }
    const insert = tx.insert(notes).values({ ...values, userId: user });
    const [row] = await (values.id === undefined ? insert.onConflictDoNothing()
      : insert.onConflictDoNothing({target:[notes.userId,notes.id]})).returning();
    if (row) return row;
    if (values.id !== undefined) {
      // A retry retrieves the caller's current row; it never reinserts or rewrites an edited note.
      const [old] = await tx.select().from(notes).where(and(eq(notes.userId, user), eq(notes.id, values.id))).limit(1);
      if (old) return old;
    }
    throw new NoteError("Could not create note");
  });
}

type Change = { [K in keyof Note]?: Note[K] | SQL };

async function mutate(
  user: TenantId, noteId: string, actor: Actor, operation: "update" | "delete" | "restore",
  decide: (current: Note) => Change | null, baseUpdatedAt?: string | null,
) {
  const target = and(eq(notes.userId, user), eq(notes.id, noteId));
  return withPipelineUser(user, async (tx) => {
    const [current] = await tx.select().from(notes).where(target).for("update").limit(1);
    if (!current) throw new NoteError("note not found");
    const conflict = baseUpdatedAt !== undefined && (current.updatedAt ?? null) !== baseUpdatedAt;
    const change = decide(current);
    if (!change) return { note: current, conflict };
    await tx.insert(noteRevisions).values({
      userId: user, noteId, operation, changedBy: actor.by,
      previousContent: current.content, previousScope: current.scope, previousExpiresAt: current.expiresAt,
      ...previousTargeting(current), skillExecutionId: actor.skillExecutionId ?? null,
      conversationId: actor.conversationId ?? null,
    });
    const [note] = await tx.update(notes).set({ ...change, updatedAt: sql`now()`, updatedBy: actor.by })
      .where(target).returning();
    return { note, conflict };
  });
}

/** The offline conflict comparison shares the row lock with the write and revision. */
export function editTenantNote(user: TenantId, id: string, patch: NoteWrite, actor: Actor, baseUpdatedAt?: string | null) {
  const noteId = assertNoteUuid(id);
  return mutate(user, noteId, actor, "update", prepareNoteEdit(noteId, patch), baseUpdatedAt);
}

export function softDeleteTenantNote(user: TenantId, id: string, actor: Actor) {
  return mutate(user, assertNoteUuid(id), actor, "delete", (current) => current.deletedAt ? null : { deletedAt: sql`now()` });
}

export function restoreTenantNote(user: TenantId, id: string, actor: Actor) {
  return mutate(user, assertNoteUuid(id), actor, "restore", (current) => current.deletedAt ? { deletedAt: null } : null);
}
