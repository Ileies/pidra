// The `question_events` outcome log: `logEvent` for a standalone write, `eventRow` for one inside a caller's scoped unit.
import { questionEvents } from "../db/schema";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";

/**
 * The row for one outcome event. A caller that writes it in the same scoped transaction as the change
 * it explains (`apply-plan.ts`, where the question row is not yet committed) inserts it itself:
 * `tx.insert(questionEvents).values(eventRow(...))`.
 */
export function eventRow(user: TenantId, questionId: string, event: string, reason: string | null = null, detail?: Record<string, unknown>) {
  return { userId: user, questionId, event, reason, detail: detail ?? null };
}

/**
 * Appends one row to the `question_events` outcome log in its own short unit. Never throws: a
 * logging failure must not lose the change it explains. Always await it: a fire-and-forget insert
 * would race the caller's next statement.
 */
export async function logEvent(
  user: TenantId,
  questionId: string,
  event: string,
  reason: string | null = null,
  detail?: Record<string, unknown>,
): Promise<void> {
  try {
    await withPipelineUser(user, (tx) => tx.insert(questionEvents).values(eventRow(user, questionId, event, reason, detail)));
  } catch (err) {
    console.error(`[questions] Failed to log ${event} for ${questionId}:`, err);
  }
}
