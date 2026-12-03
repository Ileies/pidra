// Local operational measurement only. A trusted job provides both the verified user and run;
// neither comes from an AI prompt, provider response, caller-supplied header, or ambient span.
import { and, eq, sql } from "drizzle-orm";
import type { ModelAttemptMeter, ModelAttemptUsage } from "../ai/openai";
import { pipelineRuns, runProviderAttempts } from "../db/schema";
import { requireTenantId, type TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { isUuid } from "../util/ids";

export type RunProviderScope = Readonly<{ user: TenantId; runId: string }>;
type AttemptUpdate = Pick<typeof runProviderAttempts.$inferInsert,
  "status" | "tokensIn" | "tokensOut" | "cachedInputTokens" | "reportedTier" | "httpStatus">;

const modelTiers = new Set(["auto", "default", "flex", "scale", "priority"]);
function tokenCount(value: number | null): number | null {
  return value !== null && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : null;
}
function statusCode(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}
function responseCounts(usage: ModelAttemptUsage): AttemptUpdate {
  const tokensIn = tokenCount(usage.inputTokens);
  const cached = tokenCount(usage.cachedInputTokens);
  return {
    status:"succeeded",
    tokensIn,
    tokensOut:tokenCount(usage.outputTokens),
    cachedInputTokens:cached !== null && tokensIn !== null && cached <= tokensIn ? cached : null,
    reportedTier:usage.reportedTier !== null && modelTiers.has(usage.reportedTier) ? usage.reportedTier : null,
  };
}

/** Finish the exact reserved row. A provider error/timeout carries no confirmed tokens or charge. */
export async function finishRunProviderAttempt(scope: RunProviderScope, id: string, values: AttemptUpdate): Promise<void> {
  const { user, runId } = scope;
  const updated = await withPipelineUser(user, (tx) => tx.update(runProviderAttempts)
    .set({ ...values, finishedAt:sql`now()` })
    .where(and(eq(runProviderAttempts.userId,user),eq(runProviderAttempts.runId,runId),
      eq(runProviderAttempts.id,id),eq(runProviderAttempts.status,"started")))
    .returning({ id:runProviderAttempts.id }));
  if (updated.length !== 1) throw new Error("Could not finish the provider attempt");
}

function createModelMeter(scope: RunProviderScope): ModelAttemptMeter {
  const { user, runId } = scope;
  return async (attempt, send) => {
    const id = await withPipelineUser(user, async (tx) => {
      const [run] = await tx.select({ id:pipelineRuns.id }).from(pipelineRuns)
        .where(and(eq(pipelineRuns.userId,user),eq(pipelineRuns.id,runId),eq(pipelineRuns.status,"running"))).limit(1);
      if (!run) throw new Error("A running account job is required to send a metered model request");
      const [fresh] = await tx.insert(runProviderAttempts).values({
        userId:user,runId,provider:"openai",operation:attempt.operation,
        model:attempt.model,requestedTier:attempt.requestedTier,status:"started",
      }).returning({ id:runProviderAttempts.id });
      if (!fresh) throw new Error("Could not record the model attempt");
      return fresh.id;
    });

    // A 'started' receipt is intentionally indeterminate if the process dies around dispatch.
    // No connection or transaction is held while contacting the model.
    let sent;
    try { sent = await send(); }
    catch (error) {
      // A ledger failure must not replace the provider error: retry logic reads its status. The
      // receipt then stays 'started' (indeterminate), as for a process death.
      await finishRunProviderAttempt(scope,id,{status:"failed",httpStatus:statusCode(error)}).catch(() => undefined);
      throw error;
    }
    await finishRunProviderAttempt(scope,id,responseCounts(sent.usage));
    return sent.result;
  };
}

export interface RunProviderUsage {
  readonly model: ModelAttemptMeter;
}

export function createRunProviderUsage(account: TenantId, runId: string): RunProviderUsage {
  const user = requireTenantId(account);
  if (!isUuid(runId)) throw new Error("A valid run identity is required");
  return Object.freeze({ model:createModelMeter({user,runId}) });
}
