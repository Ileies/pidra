import { and, eq } from "drizzle-orm";
import { rawItems } from "../db";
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
