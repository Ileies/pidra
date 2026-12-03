// Tenant pilot for run metadata, not an entry point for the still single-owner briefing pipeline.
import { and, desc, eq, gt, isNull, lt } from "drizzle-orm";
import { jobs, pipelineRuns, type StepAttemptError } from "../db/schema";
import { type TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { abandonedRun, STALE_RUN_HOURS } from "./stale-runs";

type RunState = "completed" | "failed";
type RunDetails = Partial<Pick<typeof pipelineRuns.$inferInsert, "durationMs" | "failedStep" | "stepErrors">>;

/** The identity originates from the trusted job dispatcher, never a request parameter. */
export async function beginTenantRun(user: TenantId, reportDate: string, scheduledJobId?: string): Promise<string | null> {
  return withPipelineUser(user, async (tx) => {
    const [row] = await tx.insert(pipelineRuns)
      .values({ userId: user, runDate: reportDate, status: "running" })
      .onConflictDoNothing()
      .returning({ id: pipelineRuns.id });
    if (!row) return null;
    // If a process dies before run creation the held job has no run proven. When it succeeds
    // the exact linkage commits with the run, before generating anything.
    if (scheduledJobId !== undefined) {
      const [attached] = await tx.update(jobs).set({runId:row.id})
        .where(and(eq(jobs.userId,user),eq(jobs.id,scheduledJobId),eq(jobs.runDate,reportDate),
          eq(jobs.kind,"private_briefing"),eq(jobs.status,"running"),isNull(jobs.runId)))
        .returning({id:jobs.id});
      if (!attached) throw new Error("The scheduled briefing run could not be attached");
    }
    return row.id;
  });
}

/** Stage 1 records only fixed source warnings for the exact own running report. */
export async function recordTenantIngestWarnings(
  user: TenantId, day: string, runId: string, failures: StepAttemptError[],
) {
  if (!failures.length) return;
  const [run] = await withPipelineUser(user,(tx) => tx.update(pipelineRuns).set({stepErrors:failures})
    .where(and(eq(pipelineRuns.userId,user),eq(pipelineRuns.id,runId),
      eq(pipelineRuns.runDate,day),eq(pipelineRuns.status,"running")))
    .returning({id:pipelineRuns.id}));
  if (!run) throw new Error("The staged ingest warning has no matching running job");
}

/** Missing, foreign or already finished runs are all reported as unchanged. */
export async function finishTenantRun(user: TenantId, runId: string, state: RunState, details: RunDetails = {}): Promise<boolean> {
  const rows = await withPipelineUser(user, (tx) => tx.update(pipelineRuns)
    .set({
      durationMs: details.durationMs, failedStep: details.failedStep, stepErrors: details.stepErrors,
      status: state, completedAt: new Date().toISOString(),
    })
    .where(and(eq(pipelineRuns.userId, user), eq(pipelineRuns.id, runId), eq(pipelineRuns.status, "running")))
    .returning({ id: pipelineRuns.id }));
  return rows.length === 1;
}

export async function listRecentTenantRuns(user: TenantId, after: string) {
  return withPipelineUser(user, (tx) => tx.select()
    .from(pipelineRuns)
    .where(and(eq(pipelineRuns.userId, user), gt(pipelineRuns.runDate, after)))
    .orderBy(desc(pipelineRuns.runDate), desc(pipelineRuns.id))
    .limit(31));
}

/** A dead runner must not hold that account's daily claim forever; never sweep other owners. `hours` is the age past which a run counts as dead. */
export async function sweepTenantStaleRuns(user: TenantId, now = new Date(), hours: number = STALE_RUN_HOURS): Promise<number> {
  const { cutoff, values } = abandonedRun(now, hours);
  const rows = await withPipelineUser(user, (tx) => tx.update(pipelineRuns).set(values)
    .where(and(eq(pipelineRuns.userId, user), eq(pipelineRuns.status, "running"), lt(pipelineRuns.startedAt, cutoff)))
    .returning({ id: pipelineRuns.id }));
  return rows.length;
}
