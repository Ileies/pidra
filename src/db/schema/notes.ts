import { index, jsonb, pgTable, primaryKey, text, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createdAt, dateStr, pk, timestamptz } from "./columns";
import { ownerId } from "./tenancy";
import { skillExecutions } from "./config";
import { chatConversations } from "./chat";

/**
 * The mutable working layer: standing instructions and Phase 6 output. Changes append the prior
 * state to `noteRevisions`; deletes are soft.
 *
 * The Drizzle-export bootstrap fixture intentionally models legacy nullable owners and keys. In a
 * migrated database, 0012 makes `(user_id, id)` the note identity and rekeys the associations below.
 * Scoped stores must compare both columns; this metadata is not the migrated conflict contract.
 */
export const notes = pgTable("notes", {
  userId: ownerId(),
  id: pk(),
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
}, (t) => [index("notes_user_id_idx").on(t.userId)]);

/** Append-only history for `notes`, holding the state *before* each change. */
export const noteRevisions = pgTable("note_revisions", {
  userId: ownerId(),
  id: pk(),
  noteId: uuid("note_id").notNull().references(() => notes.id, { onDelete: "cascade" }),
  operation: text("operation").notNull(), // update | delete | restore
  previousContent: text("previous_content"),
  previousScope: text("previous_scope"),
  previousExpiresAt: dateStr("previous_expires_at"),
  /** Targeting before the change. `previousSteps` null marks a revision from before targeting existed: a revert leaves the three targeting fields alone then. */
  previousSteps: text("previous_steps").array(),
  previousAppliesTo: jsonb("previous_applies_to").$type<{ senders?: string[]; entities?: string[]; keywords?: string[] }>(),
  previousActiveFrom: dateStr("previous_active_from"),
  changedBy: text("changed_by").notNull(), // user | chat | system | harvest
  skillExecutionId: uuid("skill_execution_id").references(() => skillExecutions.id, { onDelete: "set null" }),
  conversationId: uuid("conversation_id").references(() => chatConversations.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [index("note_revisions_user_id_idx").on(t.userId)]);

/** One row per owned note, step and run day. The migrated key includes user_id (0012);
 * the bootstrap fixture below still models the legacy primary key. */
export const noteLoads = pgTable("note_loads", {
  userId: ownerId(),
  noteId: uuid("note_id").notNull().references(() => notes.id, { onDelete: "cascade" }),
  step: text("step").notNull(), // NoteStep in src/notes/select.ts
  runDate: dateStr("run_date").notNull(),
}, (t) => [index("note_loads_user_id_idx").on(t.userId), primaryKey({ columns: [t.noteId, t.step, t.runDate] })]);
