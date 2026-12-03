import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, numeric, pgTable, text, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { dateStr, pk, timestamptz } from "./columns";
import { ownerId } from "./tenancy";

export type AudioGenerationStatus = "running" | "published" | "stale" | "failed" | "cache_hit";
export type AudioProviderAttemptStatus = "started" | "succeeded" | "failed";

/** Durable ownership claim and publishing outcome for one chapter generation; the cache is separate. */
export const audioGenerationJobs = pgTable("audio_generation_jobs", {
  id: pk(),
  userId: ownerId().notNull(),
  reportDate: dateStr("report_date").notNull(),
  chapterKey: text("chapter_key").notNull(),
  variant: text("variant").notNull(),
  status: text("status").$type<AudioGenerationStatus>().notNull(),
  startedAt: timestamptz("started_at").default(sql`now()`).notNull(),
  finishedAt: timestamptz("finished_at"),
  publishedDurationMs: integer("published_duration_ms"),
}, (t) => [
  unique("audio_generation_jobs_owner_id_uq").on(t.userId, t.id),
  uniqueIndex("audio_generation_jobs_claim_uq").on(t.userId, t.reportDate, t.chapterKey, t.variant)
    .where(sql`${t.status} IN ('running', 'failed')`),
  index("audio_generation_jobs_owner_started_idx").on(t.userId, t.startedAt),
  check("audio_generation_jobs_status_ck", sql`${t.status} IN ('running', 'published', 'stale', 'failed', 'cache_hit')`),
  check("audio_generation_jobs_dates_ck", sql`isfinite(${t.reportDate}) AND isfinite(${t.startedAt})
    AND (${t.finishedAt} IS NULL OR (isfinite(${t.finishedAt}) AND ${t.finishedAt} >= ${t.startedAt}))
    AND ((${t.status} = 'running') = (${t.finishedAt} IS NULL))`),
  check("audio_generation_jobs_duration_ck", sql`
    (${t.publishedDurationMs} IS NULL OR (${t.publishedDurationMs} >= 0 AND ${t.status} IN ('published', 'cache_hit')))
    AND (${t.status} <> 'published' OR ${t.publishedDurationMs} IS NOT NULL)`),
]);

/** One independently persisted speech provider attempt without provider content or keys. */
export const audioProviderAttempts = pgTable("audio_provider_attempts", {
  id: pk(),
  userId: ownerId().notNull(),
  jobId: uuid("job_id").notNull(),
  chars: integer("chars").notNull(),
  status: text("status").$type<AudioProviderAttemptStatus>().notNull(),
  startedAt: timestamptz("started_at").default(sql`now()`).notNull(),
  finishedAt: timestamptz("finished_at"),
  durationMs: integer("duration_ms"),
  // Storage and SQL sums are fixed-point. This is an internal estimate, never an invoice amount.
  estimatedCostUsd: numeric("estimated_cost_usd", { precision: 18, scale: 12, mode: "number" }),
}, (t) => [
  foreignKey({
    name: "audio_provider_attempts_job_owner_fk",
    columns: [t.userId, t.jobId],
    foreignColumns: [audioGenerationJobs.userId, audioGenerationJobs.id],
  }),
  index("audio_provider_attempts_owner_job_idx").on(t.userId, t.jobId),
  index("audio_provider_attempts_owner_started_idx").on(t.userId, t.startedAt),
  check("audio_provider_attempts_status_ck", sql`${t.status} IN ('started', 'succeeded', 'failed')`),
  check("audio_provider_attempts_dates_ck", sql`isfinite(${t.startedAt})
    AND (${t.finishedAt} IS NULL OR (isfinite(${t.finishedAt}) AND ${t.finishedAt} >= ${t.startedAt}))
    AND ((${t.status} = 'started') = (${t.finishedAt} IS NULL))`),
  check("audio_provider_attempts_chars_ck", sql`${t.chars} > 0`),
  check("audio_provider_attempts_outcome_ck", sql`
    (${t.durationMs} IS NULL OR ${t.durationMs} >= 0)
    AND (${t.estimatedCostUsd} IS NULL OR (${t.estimatedCostUsd} >= 0 AND ${t.estimatedCostUsd} < 'Infinity'::numeric))
    AND (${t.status} <> 'started' OR (${t.durationMs} IS NULL AND ${t.estimatedCostUsd} IS NULL))
    AND (${t.status} <> 'succeeded' OR (${t.durationMs} IS NOT NULL AND ${t.estimatedCostUsd} IS NOT NULL))`),
]);
