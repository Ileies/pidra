import { boolean, check, foreignKey, index, integer, pgTable, primaryKey, real, text, unique, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createdAt, dateStr, jsonb, pk, timestamptz, updatedAt } from "./columns";
import { ownerId } from "./tenancy";

export const sourceQuality = pgTable("source_quality", {
  userId: ownerId(),
  sourceName: text("source_name").notNull(),
  trustScore: real("trust_score").default(1.0),
  includeRate30d: real("include_rate_30d"),
  avgRevealedRelevance: real("avg_revealed_relevance"),
  qualityTrend: text("quality_trend").default("stable"), // improving | stable | declining
  lastQualityShift: dateStr("last_quality_shift"),
  promotionalRate30d: real("promotional_rate_30d"),
  compositeScore30d: real("composite_score_30d"), // 0-10 rolling 30-day average
  isActive: boolean("is_active").default(true),
  disabledAt: dateStr("disabled_at"),
  disabledReason: text("disabled_reason"),
  notes: text("notes"),
  // Filled by IMAP ingest the first time a source is seen and never re-checked once `unsubscribeCheckedAt` is set.
  unsubscribeUrl: text("unsubscribe_url"),
  unsubscribeCheckedAt: timestamptz("unsubscribe_checked_at"),
  updatedAt: updatedAt(),
}, (t) => [index("source_quality_user_id_idx").on(t.userId), primaryKey({ name: "source_quality_pkey", columns: [t.userId, t.sourceName] })]);

export const sourceDailyScores = pgTable("source_daily_scores", {
  userId: ownerId(),
  id: pk(),
  sourceName: text("source_name").notNull(),
  runDate: dateStr("run_date").notNull(),
  itemsReceived: integer("items_received").default(0),
  itemsIncluded: integer("items_included").default(0), // proxy: effectiveRelevance >= 3
  avgRelevance: real("avg_relevance"),
  avgEffectiveRelevance: real("avg_effective_relevance"),
  includeRate: real("include_rate"), // 0-1
  compositeScore: real("composite_score"), // 0-10
  createdAt: createdAt(),
}, (t) => [index("source_daily_scores_user_id_idx").on(t.userId), unique("source_daily_scores_owner_key").on(t.userId, t.sourceName, t.runDate)]);

export const contacts = pgTable("contacts", {
  userId: ownerId(),
  id: pk(),
  identifier: text("identifier").notNull(),
  name: text("name"),
  relationship: text("relationship"),
  priority: text("priority").default("normal"), // critical | high | normal | low
  contextNotes: text("context_notes"),
  firstSeen: dateStr("first_seen").default(sql`CURRENT_DATE`),
  updatedAt: updatedAt(),
  // Set by a `revise_context` correction; `seedContacts` skips locked rows on re-seed.
  locked: boolean("locked").default(false),
  // Set by `remove_context_item`. The row stays (locked) and every reader skips it; reverting clears this.
  removedAt: timestamptz("removed_at"),
  // Seeded once from the Context Builder's corpus; re-seeding never overwrites these. The pipeline increments emailCount.
  emailCount: integer("email_count").default(0),
  categories: text("categories").array().default(sql`'{}'::text[]`),
  actionCount: integer("action_count").default(0),
}, (t) => [
  index("contacts_user_id_idx").on(t.userId),
  unique("contacts_owner_key").on(t.userId, t.identifier),
  // `contacts` is an email sender directory (CLAUDE.md), so an address-less row must be impossible at the DB level too.
  check("contacts_identifier_email_like", sql`${t.identifier} LIKE '%@%.%'`),
]);

export const contextBuilderRuns = pgTable("context_builder_runs", {
  userId: ownerId(),
  id: pk(),
  mode: text("mode").notNull(), // full | update | resume
  status: text("status").notNull().default("running"), // running | completed | failed | interrupted
  startedAt: timestamptz("started_at").default(sql`now()`),
  completedAt: timestamptz("completed_at"),
  itemsIndexed: integer("items_indexed").default(0),
  itemsSkipped: integer("items_skipped").default(0),
  // What the build's model calls used (historical names). 0 on every build before 2026-12-31: nothing wrote them.
  sonnetTokensIn: integer("sonnet_tokens_in").default(0),
  sonnetTokensOut: integer("sonnet_tokens_out").default(0),
  // Unread and no longer written: old rows point at an archival file from when the harvest was also kept on disk.
  outputPath: text("output_path"),
  // The harvest itself and its only copy (`ContextDocument` in context-builder/output/builder.ts).
  document: jsonb("document").$type<{
    generatedAt: string;
    date: string;
    contacts: string;
    tasks: string;
    keep: string;
    github: string;
    fullContext: string;
  }>(),
  /** The run's failed items and phases, written by context-builder/errors.ts. */
  errorLog: jsonb("error_log").$type<{ source: string; itemId?: string; error: string; ts: string }[]>(),
  /** Live progress while `running` (`CheckpointState` in context-builder/checkpoint.ts); null once completed. */
  progress: jsonb("progress"),
}, (t) => [index("context_builder_runs_user_id_idx").on(t.userId), unique("context_builder_runs_owner_id_uq").on(t.userId, t.id)]);

export const contextBuilderIndexedItems = pgTable("context_builder_indexed_items", {
  userId: ownerId(),
  id: pk(),
  runId: uuid("run_id"),
  source: text("source").notNull(), // email | keep | tasks | github
  itemId: text("item_id").notNull(), // message-id, note id, task id, repo name
  data: jsonb("data"), // the extraction result for this item - lets a resumed run reuse it instead of re-extracting
  indexedAt: timestamptz("indexed_at").default(sql`now()`),
}, (t) => [
  index("context_builder_indexed_items_user_id_idx").on(t.userId),
  unique("context_builder_indexed_items_owner_key").on(t.userId, t.source, t.itemId),
  foreignKey({ name: "context_builder_indexed_items_run_id_owner_fk", columns: [t.userId, t.runId], foreignColumns: [contextBuilderRuns.userId, contextBuilderRuns.id] }),
]);

/** The append-only correction layer over the harvested context: rows are never deleted or edited except to flip `status`. Only `src/context/corrections.ts` writes it. */
export const contextCorrections = pgTable("context_corrections", {
  userId: ownerId(),
  id: pk(),
  targetKind: text("target_kind").notNull(), // document | contact (rows from before the entities removal can say entity, standing_context rows from before 0038)
  // Document heading, or contact identifier.
  targetKey: text("target_key").notNull(),
  operation: text("operation").notNull(), // amend | complement | retract
  /** The correct fact in the user's voice, injected verbatim into the daily synthesis payload. */
  statement: text("statement").notNull(),
  /** The wrong text being corrected, quoted from the harvest. */
  supersedesText: text("supersedes_text"),
  rationale: text("rationale"),
  /** Pre-merge snapshot of a structured row, so a revert restores exactly what was there. */
  previousState: jsonb("previous_state").$type<Record<string, unknown>>(),
  source: text("source").notNull().default("chat"), // chat | user | system
  status: text("status").notNull().default("active"), // active | reverted
  conversationId: uuid("conversation_id"),
  createdAt: createdAt(),
  revertedAt: timestamptz("reverted_at"),
}, (t) => [index("context_corrections_user_id_idx").on(t.userId)]);
