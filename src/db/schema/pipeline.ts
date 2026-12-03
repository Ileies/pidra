import { boolean, check, doublePrecision, foreignKey, index, integer, pgTable, primaryKey, real, text, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { GateDetail } from "../../pipeline/gate";
import type { ReportJson } from "../../pipeline/report-json";
import type { ActionPreview } from "../../actions/propose";
import { bytea, createdAt, dateStr, jsonb, pk, timestamptz, updatedAt } from "./columns";
import { ownerId } from "./tenancy";
import { skillExecutions } from "./config";

export const rawItems = pgTable("raw_items", {
  userId: ownerId(),
  id: pk(),
  runDate: dateStr("run_date").notNull(),
  sourceType: text("source_type").notNull(), // newsletter | personal_email | sms | calendar | todo | web_news
  sourceName: text("source_name"),
  accountId: text("account_id"), // which email account this came from (e.g. "news", "uni", "work", "private")
  messageId: text("message_id"),
  rawContent: text("raw_content"),
  receivedAt: timestamptz("received_at"),
  createdAt: createdAt(),
}, (t) => [
  index("raw_items_user_id_idx").on(t.userId),
  unique("raw_items_owner_key").on(t.userId, t.messageId),
  unique("raw_items_owner_id_uq").on(t.userId, t.id),
]);

/** The fields the pipeline reads off an extraction's JSON; the rest is whatever the extraction prompt (or a news desk) produced, read through a cast. */
export interface ExtractedJson {
  entities?: string[];
  headline?: string;
  key_claim?: string;
  topic_tags?: string[];
  /** Set instead of the claim fields when a newsletter was judged not worth extracting. */
  skip_reason?: string | null;
  /** Personal mail and SMS classification (`PersonalEmailClassification` in phase2-extract.ts). */
  type?: string;
  urgency?: string;
  deadline?: string | null;
  context_conflict?: boolean;
  calendar_event_suggested?: boolean;
  todo_suggested?: boolean;
}

export const extractions = pgTable("extractions", {
  userId: ownerId(),
  id: pk(),
  rawItemId: uuid("raw_item_id"),
  runDate: dateStr("run_date").notNull(),
  extractedJson: jsonb("extracted_json").$type<ExtractedJson | null>(),
  relevanceScore: integer("relevance_score"), // 1-5
  effectiveRelevance: real("effective_relevance"),
  novelty: text("novelty"), // new | continuation | repeat
  unknownContext: boolean("unknown_context").default(false),
  questionForUser: text("question_for_user"),
  includedInReport: boolean("included_in_report").default(false),
  revealedRelevance: integer("revealed_relevance"),
  aiFailed: boolean("ai_failed").default(false),
  /** The Phase 3 gate verdict. Null means the run predates the column; /[date]/triage shows "not recorded", not a rejection. */
  gatePassed: boolean("gate_passed"),
  gateReason: text("gate_reason"), // see GateReason in pipeline/gate.ts
  /** The arithmetic behind the verdict: trust score, corroboration, threshold, category. */
  gateDetail: jsonb("gate_detail").$type<GateDetail | null>(),
  /** Section 1 newsletter handoff, separate from the Phase 3 gate verdict. */
  synthesisHandoff: text("synthesis_handoff"), // sent | outside_synthesis_capacity
  /** Stable, one-based order among gate-passed newsletter claims. */
  synthesisOrder: integer("synthesis_order"),
  createdAt: createdAt(),
}, (t) => [
  index("extractions_user_id_idx").on(t.userId),
  unique("extractions_owner_id_uq").on(t.userId, t.id),
  foreignKey({ name: "extractions_raw_item_id_owner_fk", columns: [t.userId, t.rawItemId], foreignColumns: [rawItems.userId, rawItems.id] }),
]);

/** Mails the IMAP ingest threw away before they became a `raw_items` row, so triage can say why one never arrived. Already-ingested mails are not logged. */
export const ingestDrops = pgTable("ingest_drops", {
  userId: ownerId(),
  id: pk(),
  runDate: dateStr("run_date").notNull(),
  accountId: text("account_id"),
  sourceType: text("source_type"), // newsletter | personal_email
  sourceName: text("source_name"),
  messageId: text("message_id"),
  subject: text("subject"),
  sender: text("sender"),
  receivedAt: timestamptz("received_at"),
  // substack_system | ignored_sender | covered_by_rss | empty_content
  reason: text("reason").notNull(),
  createdAt: createdAt(),
}, (t) => [index("ingest_drops_user_id_idx").on(t.userId)]);

export const activeTopics = pgTable("active_topics", {
  userId: ownerId(),
  id: pk(),
  headline: text("headline").notNull(),
  domain: text("domain").notNull(), // AI | China | Finance | Geopolitics | Science | etc.
  runningSummary: text("running_summary"),
  firstSeen: dateStr("first_seen").notNull(),
  lastUpdated: dateStr("last_updated").notNull(),
  status: text("status").default("active"), // active | dormant | archived | resolved
  importance: text("importance").default("normal"), // high | normal | low
  updateCount: integer("update_count").default(1),
  sources: text("sources").array(),
}, (t) => [index("active_topics_user_id_idx").on(t.userId)]);

export const dailyReports = pgTable("daily_reports", {
  userId: ownerId(),
  id: pk(),
  reportDate: dateStr("report_date").notNull(),
  /** The model's markdown, the source of truth: the archive stays readable if the parser behind `reportJson` is wrong. */
  fullReport: text("full_report"),
  /** Structured form of `fullReport` (pipeline/report-json.ts). Null when the parse found no section headings; the dashboard then renders the markdown. */
  reportJson: jsonb("report_json").$type<ReportJson | null>(),
  shortSummary: text("short_summary"),
  itemCount: integer("item_count"),
  itemsIncluded: integer("items_included"),
  itemsFiltered: integer("items_filtered"),
  tokensIn: integer("tokens_in"),
  tokensOut: integer("tokens_out"),
  aiCalls: integer("ai_calls"),
  webSearchesRun: integer("web_searches_run"),
  questionGateFired: boolean("question_gate_fired").default(false),
  createdAt: createdAt(),
}, (t) => [index("daily_reports_user_id_idx").on(t.userId), unique("daily_reports_owner_key").on(t.userId, t.reportDate)]);

/** One MP3 per spoken chapter. `chapterKey` hashes the spoken text, `variant` is `<model>:<voice>`. Only `src/audio/store.ts` writes it. */
export const reportAudio = pgTable("report_audio", {
  userId: ownerId(),
  reportDate: dateStr("report_date").notNull(),
  chapterKey: text("chapter_key").notNull(),
  variant: text("variant").notNull(),
  audio: bytea("audio").notNull(),
  durationMs: integer("duration_ms").notNull(),
  chars: integer("chars").notNull(),
  createdAt: createdAt(),
}, (t) => [
  index("report_audio_user_id_idx").on(t.userId),
  primaryKey({ name: "report_audio_pkey", columns: [t.userId, t.reportDate, t.chapterKey, t.variant] }),
]);

/** Atomic, shared limit for every Brave API request, including retries and assistant searches. */
export const braveDailyUsage = pgTable("brave_daily_usage", {
  day: dateStr("day").primaryKey(),
  calls: integer("calls").notNull().default(0),
}, (t) => [check("brave_daily_usage_calls_range", sql`${t.calls} BETWEEN 0 AND 30`)]);

/** Quick actions: one-tap buttons beside a personal item, proposed by a separate model call in Phase 5. Only `src/actions/store.ts` writes it; a discarded proposal is kept with its reason. */
export const reportActions = pgTable("report_actions", {
  userId: ownerId(),
  id: pk(),
  runDate: dateStr("run_date").notNull(),
  kind: text("kind").notNull(), // add_event | update_event | add_todo | complete_todo
  skillName: text("skill_name").notNull(),
  /** Exactly what the skill receives. */
  parameters: jsonb("parameters").notNull().$type<Record<string, unknown>>(),
  /** What the button shows. Display only. */
  preview: jsonb("preview").notNull().$type<ActionPreview>(),
  /** The model's one-line reason, shown beside an unattached action. */
  reason: text("reason"),
  /** The mails behind it; the dashboard attaches the button to the report entry citing them. */
  sourceExtractionIds: uuid("source_extraction_ids").array().notNull(),
  // proposed | running | done | failed | queued | dismissed | discarded
  status: text("status").notNull().default("proposed"),
  /** Why it was discarded, or what the skill said when it ran or failed. */
  statusDetail: text("status_detail"),
  skillExecutionId: uuid("skill_execution_id"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  index("report_actions_user_id_idx").on(t.userId),
  foreignKey({ name: "report_actions_skill_execution_id_owner_fk", columns: [t.userId, t.skillExecutionId], foreignColumns: [skillExecutions.userId, skillExecutions.id] })
    .onDelete("set null"),
]);

export const feedbackEvents = pgTable("feedback_events", {
  userId: ownerId(),
  id: pk(),
  extractionId: uuid("extraction_id"),
  eventType: text("event_type"), // downstream_action | explicit_plus | explicit_minus | weekly_review
  signalValue: integer("signal_value"),
  createdAt: createdAt(),
}, (t) => [
  index("feedback_events_user_id_idx").on(t.userId),
  foreignKey({ name: "feedback_events_extraction_id_owner_fk", columns: [t.userId, t.extractionId], foreignColumns: [extractions.userId, extractions.id] }),
]);

export const pushSubscriptions = pgTable("push_subscriptions", {
  userId: ownerId(),
  id: pk(),
  endpoint: text("endpoint").unique().notNull(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  createdAt: createdAt(),
}, (t) => [index("push_subscriptions_user_id_idx").on(t.userId)]);

export interface StepAttemptError {
  step: string;
  attempt: number;
  error: string;
  stack?: string;
  ts: string;
}

export const pipelineRuns = pgTable("pipeline_runs", {
  userId: ownerId(),
  id: pk(),
  runDate: dateStr("run_date").notNull(),
  status: text("status").notNull().default("running"), // running | completed | failed
  failedStep: text("failed_step"),
  stepErrors: jsonb("step_errors").$type<StepAttemptError[]>(),
  startedAt: timestamptz("started_at").default(sql`now()`),
  completedAt: timestamptz("completed_at"),
  durationMs: integer("duration_ms"),
  /** Estimated USD spent speaking this run's report, added to by `src/audio/store.ts` as chapters are first played. Always on the newest run of the date. */
  audioCostUsd: doublePrecision("audio_cost_usd").notNull().default(0),
}, (t) => [
  index("pipeline_runs_user_id_idx").on(t.userId),
  unique("pipeline_runs_owner_id_uq").on(t.userId, t.id),
  uniqueIndex("pipeline_runs_one_running").on(t.userId, t.runDate).where(sql`${t.status} = 'running'`),
]);

/** One row per measured stretch of a run (`src/util/trace.ts`). Spans nest through `parent_id`; counters are self values, the dashboard sums descendants. */
export const pipelineRunSteps = pgTable("pipeline_run_steps", {
  userId: ownerId(),
  id: uuid("id").primaryKey(),
  runId: uuid("run_id").notNull(),
  parentId: uuid("parent_id"),
  step: text("step").notNull(),
  attempt: integer("attempt").notNull().default(1),
  status: text("status").notNull().default("running"), // running | ok | failed
  startedAt: timestamptz("started_at").notNull(),
  endedAt: timestamptz("ended_at"),
  durationMs: integer("duration_ms"),
  tokensIn: integer("tokens_in").notNull().default(0),
  tokensOut: integer("tokens_out").notNull().default(0),
  aiCalls: integer("ai_calls").notNull().default(0),
  searchCalls: integer("search_calls").notNull().default(0),
  flexRetries: integer("flex_retries").notNull().default(0),
  detail: jsonb("detail").$type<Record<string, unknown>>(),
}, (t) => [
  index("pipeline_run_steps_user_id_idx").on(t.userId),
  foreignKey({ name: "pipeline_run_steps_run_id_owner_fk", columns: [t.userId, t.runId], foreignColumns: [pipelineRuns.userId, pipelineRuns.id] }).onDelete("cascade"),
]);

/**
 * Evaluation ledger for Jev decisions (src/ai/jev-ledger.ts). One row per run, task, subject, model
 * and rubric version; a retry updates it. Holds a state hash and source IDs, never source text.
 */
export const jevDecisions = pgTable("jev_decisions", {
  userId: ownerId(),
  id: pk(),
  runId: uuid("run_id").notNull(),
  task: text("task").notNull(), // JevTask in src/ai/jev.ts
  /** extractions.id or the news story's stable key; the caller picks one per task. */
  subjectKey: text("subject_key").notNull(),
  model: text("model").notNull(),
  rubricVersion: text("rubric_version").notNull(),
  mode: text("mode").notNull(), // shadow | active
  status: text("status").notNull(), // ok | error
  stateHash: text("state_hash").notNull(),
  /** Full answers including every option probability; null on error. */
  answers: jsonb("answers").$type<Record<string, unknown> | null>(),
  errorCode: text("error_code"),
  errorMessage: text("error_message"),
  tokensIn: integer("tokens_in"),
  tokensOut: integer("tokens_out"),
  latencyMs: integer("latency_ms").notNull(),
  /** True only when an active-mode decision changed what the report contained. */
  influencedReport: boolean("influenced_report").notNull().default(false),
  createdAt: createdAt(),
}, (t) => [
  index("jev_decisions_user_id_idx").on(t.userId),
  foreignKey({ name: "jev_decisions_run_id_owner_fk", columns: [t.userId, t.runId], foreignColumns: [pipelineRuns.userId, pipelineRuns.id] }).onDelete("cascade"),
  unique("jev_decisions_identity").on(t.runId, t.task, t.subjectKey, t.model, t.rubricVersion),
  check("jev_decisions_mode", sql`${t.mode} in ('shadow', 'active')`),
  check("jev_decisions_status", sql`${t.status} in ('ok', 'error')`),
]);

/**
 * Per-run candidate ledger (src/evaluation/run-candidates.ts): what became of every newsletter claim
 * and news story in one run, frozen after Phase 6. Deliberately no foreign key to `extractions`: a
 * Phase 2 rerun deletes those rows and this trail has to outlive that. Ids and verdicts only, no text.
 */
export const runCandidates = pgTable("run_candidates", {
  userId: ownerId(),
  id: pk(),
  runId: uuid("run_id").notNull(),
  extractionId: uuid("extraction_id").notNull(),
  rawItemId: uuid("raw_item_id"),
  sourceType: text("source_type").notNull(), // newsletter | web_news
  sourceName: text("source_name"),
  aiFailed: boolean("ai_failed"),
  relevanceScore: integer("relevance_score"),
  effectiveRelevance: real("effective_relevance"),
  novelty: text("novelty"),
  gatePassed: boolean("gate_passed"),
  gateReason: text("gate_reason"),
  gateDetail: jsonb("gate_detail").$type<GateDetail | null>(),
  synthesisHandoff: text("synthesis_handoff"),
  synthesisOrder: integer("synthesis_order"),
  /** One-based position in the News editor's input (desk order, then significance); web_news that passed the gate only. */
  newsEditorOrder: integer("news_editor_order"),
  includedInReport: boolean("included_in_report").notNull(),
  /** `CandidateOutcome` from src/evaluation/baseline.ts, as of the snapshot. */
  outcome: text("outcome").notNull(),
  createdAt: createdAt(),
}, (t) => [
  index("run_candidates_user_id_idx").on(t.userId),
  foreignKey({ name: "run_candidates_run_id_owner_fk", columns: [t.userId, t.runId], foreignColumns: [pipelineRuns.userId, pipelineRuns.id] }).onDelete("cascade"),
  unique("run_candidates_identity").on(t.runId, t.extractionId),
]);

/** Acknowledgements for dashboard notifications; the notifications themselves are projections of the source tables. */
export const notificationReads = pgTable("notification_reads", {
  userId: ownerId(),
  notificationKey: text("notification_key").notNull(),
  readAt: timestamptz("read_at").default(sql`now()`),
}, (t) => [
  index("notification_reads_user_id_idx").on(t.userId),
  primaryKey({ name: "notification_reads_pkey", columns: [t.userId, t.notificationKey] }),
]);
