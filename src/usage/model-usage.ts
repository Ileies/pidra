// Counts the model tokens no briefing trace sees, per account, UTC day and kind of work (`model_usage`, migration 0025).
// The entry point of such work names the account once with `meterModelUsage`; `src/ai/openai.ts` reports every call.
// Measurement only: limits are `account-budget.ts`, a run's own tokens `util/trace.ts`, speech `audio_provider_attempts`.
import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import { modelUsage, type ModelUsageKind } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";
import { utcDay } from "../util/time";

const scope = new AsyncLocalStorage<{ user: TenantId; kind: ModelUsageKind }>();

/** Counts every model call `work` makes as `kind` of `user`, also those made after it returned (a streamed turn). Never wrap a briefing run: its calls are already on its steps. */
export const meterModelUsage = <T>(user: TenantId, kind: ModelUsageKind, work: () => Promise<T>): Promise<T> => scope.run({ user, kind }, work);

/** After a model call. A no-op outside `meterModelUsage`; a failed write is printed and dropped, the answer is worth more than its count. */
export async function noteModelUsage(tokensIn: number, tokensOut: number): Promise<void> {
  const s = scope.getStore();
  if (!s) return;
  try {
    await withPipelineUser(s.user, (tx) => tx.insert(modelUsage)
      .values({ userId: s.user, day: utcDay(), kind: s.kind, calls: 1, tokensIn, tokensOut })
      .onConflictDoUpdate({
        target: [modelUsage.userId, modelUsage.day, modelUsage.kind],
        set: {
          calls: sql`${modelUsage.calls} + 1`,
          tokensIn: sql`${modelUsage.tokensIn} + ${tokensIn}`,
          tokensOut: sql`${modelUsage.tokensOut} + ${tokensOut}`,
        },
      }));
  } catch {
    console.warn(`[usage] could not record ${s.kind} model usage`);
  }
}
