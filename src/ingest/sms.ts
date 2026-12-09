import { and, eq, lt, notExists } from "drizzle-orm";
import { extractions, rawItems } from "../db";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { utcDay } from "../util/time";

export interface SmsPayload {
  from?: string;
  body?: string;
  timestamp?: number;
  /** The receiving phone's own number in international format, so several forwarding phones stay distinguishable. */
  mobile?: string;
}

export type SmsResult = "stored" | "duplicate" | "invalid";

/** Stores one forwarded SMS as a raw item of `user`; the Android forwarder retries, so a repeat is a no-op. */
export async function storeSms(user: TenantId, payload: SmsPayload): Promise<SmsResult> {
  const from = payload.from?.trim();
  const text = payload.body?.trim();
  if (!from || !text) return "invalid";

  const mobile = typeof payload.mobile === "string" ? payload.mobile.trim() : "";
  const tsMs = payload.timestamp ?? Date.now();
  // Without `mobile` the id keeps its old shape, so a forwarder that never sends it still dedupes against stored rows.
  const messageId = mobile ? `sms:${mobile}:${from}:${tsMs}` : `sms:${from}:${tsMs}`;
  const receivedAt = new Date(tsMs).toISOString();
  return withPipelineUser(user, async (tx) => {
    const [existing] = await tx.select({ id: rawItems.id }).from(rawItems)
      .where(and(eq(rawItems.userId, user), eq(rawItems.messageId, messageId))).limit(1);
    if (existing) return "duplicate";
    await tx.insert(rawItems).values({
      userId: user,
      runDate: utcDay(new Date(tsMs)),
      sourceType: "sms",
      sourceName: from,
      messageId,
      rawContent: `${mobile ? `To: ${mobile}\n` : ""}From: ${from}\n\n${text}`,
      receivedAt,
    });
    return "stored";
  });
}

/**
 * Moves every SMS that no run has extracted yet onto `runDate` and returns how many moved. The webhook
 * dates a message by the day it arrived, but extraction loads only the run's own date, so without this
 * a message received after that day's run would never reach a briefing. Phase 1 calls it; a message
 * with any extraction row (even a failed one) stays on the date it was processed under.
 */
export async function carryUnprocessedSms(user: TenantId, runDate: string): Promise<number> {
  return withPipelineUser(user, async (tx) => {
    const moved = await tx.update(rawItems).set({ runDate })
      .where(and(
        eq(rawItems.userId, user), eq(rawItems.sourceType, "sms"), lt(rawItems.runDate, runDate),
        notExists(tx.select({ one: extractions.id }).from(extractions)
          .where(and(eq(extractions.userId, rawItems.userId), eq(extractions.rawItemId, rawItems.id)))),
      ))
      .returning({ id: rawItems.id });
    return moved.length;
  });
}
