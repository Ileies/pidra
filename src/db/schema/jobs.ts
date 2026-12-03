import { sql } from "drizzle-orm";
import { check, index, pgTable, text, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { dateStr, pk, timestamptz } from "./columns";
import { scopedOwnerId } from "./tenancy";

export type JobKind = "private_briefing";
export type JobStatus = "queued" | "running" | "completed" | "failed" | "blocked";
export type JobFailure = "briefing_failed" | "already_running" | "no_longer_running";

/** One durable automatic briefing slot per reader and local day. No payload or provider error text. */
export const jobs = pgTable("jobs", {
  id: pk(),
  userId: scopedOwnerId(),
  kind: text("kind").$type<JobKind>().notNull().default("private_briefing"),
  runDate: dateStr("run_date").notNull(),
  runAfter: timestamptz("run_after").notNull(),
  // 0010 adds the composite FK in migration SQL, absent from the additive Drizzle bootstrap.
  runId: uuid("run_id"),
  status: text("status").$type<JobStatus>().notNull().default("queued"),
  lockedAt: timestamptz("locked_at"),
  finishedAt: timestamptz("finished_at"),
  failure: text("failure").$type<JobFailure>(),
}, (t) => [
  unique("jobs_owner_slot_uq").on(t.userId, t.kind, t.runDate),
  uniqueIndex("jobs_run_link_uq").on(t.runId).where(sql`${t.runId} IS NOT NULL`),
  check("jobs_queued_run_ck", sql`${t.status} <> 'queued' OR ${t.runId} IS NULL`),
  index("jobs_owner_queued_idx").on(t.userId, t.runAfter, t.id).where(sql`${t.status} = 'queued'`),
  check("jobs_kind_ck", sql`${t.kind} = 'private_briefing'`),
  check("jobs_status_ck", sql`${t.status} IN ('queued', 'running', 'completed', 'failed', 'blocked')`),
  check("jobs_time_ck", sql`
    isfinite(${t.runDate}) AND isfinite(${t.runAfter})
    AND (${t.lockedAt} IS NULL OR (isfinite(${t.lockedAt}) AND ${t.lockedAt} >= ${t.runAfter}))
    AND (${t.finishedAt} IS NULL OR (isfinite(${t.finishedAt}) AND ${t.lockedAt} IS NOT NULL AND ${t.finishedAt} >= ${t.lockedAt}))
    AND ((${t.status} = 'queued') = (${t.lockedAt} IS NULL))
    AND ((${t.status} IN ('queued', 'running')) = (${t.finishedAt} IS NULL))`),
  check("jobs_failure_ck", sql`CASE ${t.status}
    WHEN 'failed' THEN ${t.failure} IS NOT DISTINCT FROM 'briefing_failed'
    WHEN 'blocked' THEN ${t.failure} IS NOT NULL AND ${t.failure} IN ('already_running', 'no_longer_running')
    ELSE ${t.failure} IS NULL
  END`),
]);
