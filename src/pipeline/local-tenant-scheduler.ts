// A clock-driven staging adapter, not a timer, service, production dispatcher, or web endpoint.
// The caller supplies already-provisioned synthetic accounts; there is no global account scan.
import { and, eq, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { usesDisposableTenantDatabase } from "../db";
import { jobs, users } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import { requireTenantId, type TenantId } from "../db/tenant-id";
import { isLocalDate, isTimeZone, localDay, zonedToIso } from "../util/time";
import { isUuid } from "../util/ids";
import { rehearsePrivateBriefing, type FixturePrivateBriefingOptions } from "./local-tenant-extraction";

type Schedule = Readonly<{ user: TenantId; timeZone: string }>;
type Clock = () => Date;
type NotStarted = "not_due" | "ineligible";
type TickStatus = NotStarted | "queued" | "already_enqueued";
type DispatchStatus = NotStarted | "no_queued_job" | "completed" | "failed" | "blocked";
type Outcome =
  | { status: "completed"; failure: null }
  | { status: "failed"; failure: "briefing_failed" }
  | { status: "blocked"; failure: "already_running" | "no_longer_running" };

const kind = "private_briefing" as const;
// Reuse the established 06:30 morning delivery, interpreted in the supplied test account's zone.
// Arbitrary delivery times (including nonexistent/repeated wall-clock slots) aren't enabled.
const DELIVERY_TIME = "06:30";

function assertSchedulerFixture() {
  if (process.env.PIDRA_TENANT_SCHEDULER_FIXTURE !== "1"
    || process.env.PIDRA_TENANT_EXTRACTION_FIXTURE !== "1" || !usesDisposableTenantDatabase()) {
    throw new Error("Briefing scheduling requires explicit local fixture flags and the disposable database");
  }
}

function dueOccurrence(schedule: Schedule, clock: Clock) {
  assertSchedulerFixture();
  const user = requireTenantId(schedule.user);
  const now = clock().toISOString();
  if (!isTimeZone(schedule.timeZone) || /^[+-]/.test(schedule.timeZone)) {
    throw new Error("A fixture account requires an explicit IANA time zone");
  }
  const day = localDay(now,schedule.timeZone);
  const runAfter = zonedToIso(day + "T" + DELIVERY_TIME,schedule.timeZone);
  if (runAfter === null) throw new Error("Could not compute the fixture's morning slot");
  // A late same-day tick can find today's slot without consulting ephemeral process state.
  // No attempt to infer or backfill an earlier local day on this path.
  return { user, day, now, runAfter, due: now >= runAfter };
}

const eligibleUser = (user: TenantId) => and(
  eq(users.id,user),eq(users.status,"active"),isNotNull(users.emailVerifiedAt),isNull(users.deletedAt),
);

export async function rehearseBriefingScheduleTick(schedule: Schedule, clock: Clock): Promise<TickStatus> {
  const { user, day, runAfter, due } = dueOccurrence(schedule,clock);
  if (!due) return "not_due";

  return withPipelineUser(user,async (tx) => {
    const [eligible] = await tx.select({id:users.id}).from(users).where(eligibleUser(user));
    if (!eligible) return "ineligible";
    // Terminal queued occurrences are kept too: a new scheduler process must never regenerate
    // a paid report for this same scheduled slot just because the pipeline run already completed.
    const [job] = await tx.insert(jobs).values({userId:user,kind,runDate:day,runAfter})
      .onConflictDoNothing({target:[jobs.userId,jobs.kind,jobs.runDate]}).returning({id:jobs.id});
    return job ? "queued" : "already_enqueued";
  });
}

/** Claim at most one slot for this already-scoped account, then release the DB before drafting. */
export async function rehearseBriefingDispatch(
  schedule: Schedule, clock: Clock, options: FixturePrivateBriefingOptions,
): Promise<DispatchStatus> {
  const { user, day, now, due } = dueOccurrence(schedule,clock);
  if (!due) return "not_due";

  const claim = await withPipelineUser(user,async (tx) => {
    // Recheck at claim, not just when the slot was enqueued. This isn't cancellation of an
    // already executing job and doesn't infer entitlement or billing from that status.
    const [eligible] = await tx.select({id:users.id}).from(users).where(eligibleUser(user));
    if (!eligible) return {status:"ineligible"} as const;
    const [job] = await tx.select({id:jobs.id}).from(jobs).where(and(
      eq(jobs.userId,user),eq(jobs.kind,kind),eq(jobs.runDate,day),eq(jobs.status,"queued"),lte(jobs.runAfter,now),
    )).limit(1).for("update",{skipLocked:true});
    if (!job) return {status:"no_queued_job"} as const;
    await tx.update(jobs).set({status:"running",lockedAt:now})
      .where(and(eq(jobs.userId,user),eq(jobs.id,job.id),eq(jobs.status,"queued")));
    return {status:"claimed",id:job.id} as const;
  });
  if (claim.status !== "claimed") return claim.status;

  let outcome: Outcome;
  try {
    const status = await rehearsePrivateBriefing(user,day,options,claim.id);
    outcome = status === "completed" ? {status:"completed",failure:null} : {status:"blocked",failure:status};
  } catch {
    // Provider/DB exceptions and potentially private content are not stored on the job.
    outcome = {status:"failed",failure:"briefing_failed"};
  }

  // Report publication is already committed or didn't succeed. If interrupted before this
  // final receipt, keep the indeterminate running claim (never auto-retry at this layer).
  const finishedAt = clock().toISOString();
  const finished = await withPipelineUser(user,async (tx) => {
    const key = and(eq(jobs.userId,user),eq(jobs.id,claim.id),eq(jobs.runDate,day),eq(jobs.kind,kind));
    const [updated] = await tx.update(jobs).set({
      ...outcome,finishedAt:sql`greatest(${jobs.lockedAt}, ${finishedAt}::timestamptz)`,
    }).where(and(key,eq(jobs.status,"running"))).returning({id:jobs.id});
    if (updated || outcome.status !== "completed") return !!updated;
    // A recovery process can commit after publication but before the original worker's receipt.
    const [reconciled] = await tx.select({id:jobs.id}).from(jobs)
      .where(and(key,eq(jobs.status,"completed"),isNotNull(jobs.runId)));
    return !!reconciled;
  });
  if (!finished) throw new Error("The scheduled briefing claim could not be finalized");
  return outcome.status;
}

/** Complete one explicitly named, owner-scoped held job from durable publication proof only. */
export async function rehearseReconcileBriefingJob(
  account: TenantId, day: string, jobId: string, clock: Clock,
): Promise<boolean> {
  assertSchedulerFixture();
  const user = requireTenantId(account);
  if (!isLocalDate(day) || day.startsWith("0000-") || !isUuid(jobId)) {
    throw new TypeError("Reconciliation requires an exact job ID and local report date");
  }
  const now = clock().toISOString();
  return withPipelineUser(user,async (tx) => {
    // Lock the actual report version and job together before settling. A concurrent rewrite or
    // finalizer is skipped rather than guessed at. No model/provider/work dispatch is reachable.
    const [row] = await tx.execute<{id:string}>(sql`
      WITH proof AS (
        SELECT j.id
        FROM public.jobs AS j
        JOIN public.pipeline_runs AS r ON r.user_id = j.user_id AND r.run_date = j.run_date AND r.id = j.run_id
        JOIN public.daily_reports AS d ON d.user_id = r.user_id AND d.report_date = r.run_date
          AND d.scheduled_run_id = r.id
        WHERE j.user_id = ${user}::uuid AND j.run_date = ${day}::date AND j.id = ${jobId}::uuid
          AND j.kind = 'private_briefing' AND j.status = 'running'
          AND r.status = 'completed' AND r.completed_at IS NOT NULL AND d.full_report IS NOT NULL
        FOR UPDATE OF j,d SKIP LOCKED
      )
      UPDATE public.jobs AS j SET status = 'completed', finished_at = greatest(j.locked_at, ${now}::timestamptz)
      FROM proof WHERE j.id = proof.id AND j.user_id = ${user}::uuid AND j.run_date = ${day}::date
        AND j.kind = 'private_briefing' AND j.status = 'running'
      RETURNING j.id
    `);
    return !!row;
  });
}
