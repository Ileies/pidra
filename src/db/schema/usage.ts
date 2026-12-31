import { sql } from "drizzle-orm";
import { bigint, check, foreignKey, index, integer, pgTable, primaryKey, text, uuid } from "drizzle-orm/pg-core";
import { dateStr, pk, timestamptz } from "./columns";
import { pipelineRuns } from "./pipeline";
import { scopedOwnerId } from "./tenancy";

export type RunProvider = "openai" | "brave";
export type RunProviderOperation = "extraction" | "synthesis" | "conversation" | "web" | "news" | "context";
export type RunProviderAttemptStatus = "started" | "succeeded" | "failed";
export type ModelUsageKind = "assistant" | "deepen" | "meta_run";

/** Model tokens spent outside a briefing run, summed per account, UTC day and kind. Only `src/usage/model-usage.ts` writes it. */
export const modelUsage = pgTable("model_usage", {
  userId: scopedOwnerId(),
  day: dateStr("day").notNull(),
  kind: text("kind").$type<ModelUsageKind>().notNull(),
  calls: integer("calls").notNull(),
  tokensIn: bigint("tokens_in", { mode: "number" }).notNull(),
  tokensOut: bigint("tokens_out", { mode: "number" }).notNull(),
}, (t) => [
  primaryKey({ name: "model_usage_pkey", columns: [t.userId, t.day, t.kind] }),
  check("model_usage_kind_ck", sql`${t.kind} IN ('assistant', 'deepen', 'meta_run')`),
  check("model_usage_counts_ck", sql`${t.calls} > 0 AND ${t.tokensIn} >= 0 AND ${t.tokensOut} >= 0`),
]);

/** One provider attempt in an authenticated run. Usage metadata only; no source data or price. */
export const runProviderAttempts = pgTable("run_provider_attempts", {
  id: pk(),
  userId: scopedOwnerId(),
  runId: uuid("run_id").notNull(),
  provider: text("provider").$type<RunProvider>().notNull(),
  operation: text("operation").$type<RunProviderOperation>().notNull(),
  model: text("model"),
  requestedTier: text("requested_tier"),
  reportedTier: text("reported_tier"),
  status: text("status").$type<RunProviderAttemptStatus>().notNull(),
  startedAt: timestamptz("started_at").default(sql`now()`).notNull(),
  finishedAt: timestamptz("finished_at"),
  // Exact UTC reservation day returned by the platform-cap operation, not the report's day.
  quotaDay: dateStr("quota_day"),
  httpStatus: integer("http_status"),
  tokensIn: integer("tokens_in"),
  tokensOut: integer("tokens_out"),
  cachedInputTokens: integer("cached_input_tokens"),
}, (t) => [
  foreignKey({
    name: "run_provider_attempts_run_owner_fk",
    columns: [t.userId, t.runId],
    foreignColumns: [pipelineRuns.userId, pipelineRuns.id],
  }),
  index("run_provider_attempts_owner_run_idx").on(t.userId, t.runId),
  index("run_provider_attempts_owner_started_idx").on(t.userId, t.startedAt),
  check("run_provider_attempts_provider_operation_ck", sql`
    (${t.provider} = 'openai' AND ${t.operation} IN ('extraction', 'synthesis', 'conversation') AND ${t.quotaDay} IS NULL)
    OR (${t.provider} = 'brave' AND ${t.operation} IN ('web', 'news', 'context')
      AND ${t.quotaDay} IS NOT NULL AND isfinite(${t.quotaDay})
      AND ${t.model} IS NULL AND ${t.requestedTier} IS NULL AND ${t.reportedTier} IS NULL
      AND ${t.tokensIn} IS NULL AND ${t.tokensOut} IS NULL AND ${t.cachedInputTokens} IS NULL)`),
  check("run_provider_attempts_status_ck", sql`${t.status} IN ('started', 'succeeded', 'failed')`),
  check("run_provider_attempts_time_ck", sql`
    isfinite(${t.startedAt}) AND (${t.finishedAt} IS NULL OR (isfinite(${t.finishedAt}) AND ${t.finishedAt} >= ${t.startedAt}))
    AND ((${t.status} = 'started') = (${t.finishedAt} IS NULL))`),
  check("run_provider_attempts_metadata_ck", sql`
    (${t.model} IS NULL OR ${t.model} ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')
    AND (${t.requestedTier} IS NULL OR ${t.requestedTier} ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$')
    AND (${t.reportedTier} IS NULL OR ${t.reportedTier} ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$')`),
  check("run_provider_attempts_outcomes_ck", sql`
    (${t.httpStatus} IS NULL OR ${t.httpStatus} BETWEEN 100 AND 599)
    AND (${t.tokensIn} IS NULL OR ${t.tokensIn} >= 0)
    AND (${t.tokensOut} IS NULL OR ${t.tokensOut} >= 0)
    AND (${t.cachedInputTokens} IS NULL OR
      (${t.cachedInputTokens} >= 0 AND (${t.tokensIn} IS NULL OR ${t.cachedInputTokens} <= ${t.tokensIn})))
    AND (${t.status} <> 'started' OR
      (${t.httpStatus} IS NULL AND ${t.reportedTier} IS NULL AND ${t.tokensIn} IS NULL AND ${t.tokensOut} IS NULL AND ${t.cachedInputTokens} IS NULL))`),
]);
