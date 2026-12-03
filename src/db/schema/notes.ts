import { index, jsonb, pgTable, primaryKey, text, foreignKey, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createdAt, dateStr, pk, timestamptz } from "./columns";
import { ownerId } from "./tenancy";
import { skillExecutions } from "./config";
import { chatConversations } from "./chat";

/**
 * The mutable working layer: standing instructions and Phase 6 output. Changes append the prior
 * state to `noteRevisions`; deletes are soft.
 *
 * Migration 0012 makes `(user_id, id)` the note identity (`notes_pkey`) and every association below
 * a composite key on it, so a lookup by `id` alone is only safe under the row-level scope.
 */
export const notes = pgTable("notes", {
  userId: ownerId(),
  id: uuid("id").notNull().default(sql`gen_random_uuid()`),
  content: text("content").notNull(),
  scope: text("scope").notNull(), // global | intel | personal | contact | search
  createdAt: createdAt(),
  expiresAt: dateStr("expires_at"),
  createdBy: text("created_by").default("system"), // system | user | chat | harvest
  updatedAt: timestamptz("updated_at"),
  updatedBy: text("updated_by"), // user | chat | system | harvest - never rewrites createdBy
  /** Soft delete. Every consumer must filter `deleted_at IS NULL`. */
  deletedAt: timestamptz("deleted_at"),
  /** The review question(s) `absorbReviewAnswers` drew this note from; empty for any other source. */
  sourceQuestionIds: uuid("source_question_ids").array().notNull().default(sql`'{}'::uuid[]`),
  /** Identity of a note seeded from Keep (`keep_rule_<note id>`), unique where set; such a row is never purged from the trash. */
  sourceKey: text("source_key"),
  /** Pipeline steps that load this note (`NoteStep` in src/notes/select.ts); empty means every step its scope reaches. */
  steps: text("steps").array().notNull().default(sql`'{}'::text[]`),
  /** Narrowing to the item being processed: `{ senders?, entities?, keywords? }` (`NoteTargets` in src/notes/select.ts). Null means always. */
  appliesTo: jsonb("applies_to").$type<{ senders?: string[]; entities?: string[]; keywords?: string[] }>(),
  /** First day the note is live; pairs with `expiresAt`. Null means live from creation. */
  activeFrom: dateStr("active_from"),
}, (t) => [
  index("notes_user_id_idx").on(t.userId),
  primaryKey({ name: "notes_pkey", columns: [t.userId, t.id] }),
  uniqueIndex("notes_owner_source_key_uq").on(t.userId, t.sourceKey).where(sql`${t.sourceKey} IS NOT NULL`),
]);

/** Append-only history for `notes`, holding the state *before* each change. */
export const noteRevisions = pgTable("note_revisions", {
  userId: ownerId(),
  id: pk(),
  noteId: uuid("note_id").notNull(),
  operation: text("operation").notNull(), // update | delete | restore
  previousContent: text("previous_content"),
  previousScope: text("previous_scope"),
  previousExpiresAt: dateStr("previous_expires_at"),
  /** Targeting before the change. `previousSteps` null marks a revision from before targeting existed: a revert leaves the three targeting fields alone then. */
  previousSteps: text("previous_steps").array(),
  previousAppliesTo: jsonb("previous_applies_to").$type<{ senders?: string[]; entities?: string[]; keywords?: string[] }>(),
  previousActiveFrom: dateStr("previous_active_from"),
  changedBy: text("changed_by").notNull(), // user | chat | system | harvest
  skillExecutionId: uuid("skill_execution_id"),
  conversationId: uuid("conversation_id"),
  createdAt: createdAt(),
}, (t) => [
  index("note_revisions_user_id_idx").on(t.userId),
  foreignKey({ name: "note_revisions_note_id_owner_fk", columns: [t.userId, t.noteId], foreignColumns: [notes.userId, notes.id] }).onDelete("cascade"),
  foreignKey({ name: "note_revisions_skill_execution_id_owner_fk", columns: [t.userId, t.skillExecutionId], foreignColumns: [skillExecutions.userId, skillExecutions.id] })
    .onDelete("set null"),
  foreignKey({ name: "note_revisions_conversation_id_owner_fk", columns: [t.userId, t.conversationId], foreignColumns: [chatConversations.userId, chatConversations.id] })
    .onDelete("set null"),
]);

/** One row per owned note, step and run day; the key and the note reference both include `user_id` (0012). */
export const noteLoads = pgTable("note_loads", {
  userId: ownerId(),
  noteId: uuid("note_id").notNull(),
  step: text("step").notNull(), // NoteStep in src/notes/select.ts
  runDate: dateStr("run_date").notNull(),
}, (t) => [
  index("note_loads_user_id_idx").on(t.userId),
  primaryKey({ name: "note_loads_pkey", columns: [t.userId, t.noteId, t.step, t.runDate] }),
  foreignKey({ name: "note_loads_note_id_owner_fk", columns: [t.userId, t.noteId], foreignColumns: [notes.userId, notes.id] }).onDelete("cascade"),
]);
