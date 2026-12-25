// Constant-time check of a shared secret against its configured value. Used by the SMS webhook (`SMS_WEBHOOK_SECRET`) and the
// dashboard's `/setup` bootstrap (`AUTH_SETUP_TOKEN`). The dashboard-to-bridge secret is not compared directly: see ./bridge-token.ts.
import { createHash, timingSafeEqual } from "node:crypto";

/** Fails closed: with no configured secret nothing is authorized. Hashing first makes both sides
 *  the same length, so the compare leaks neither content nor length. */
export function secretAuthorized(configured: string | undefined, supplied: string | undefined): boolean {
  if (!configured || !supplied) return false;
  const a = createHash("sha256").update(configured).digest();
  const b = createHash("sha256").update(supplied).digest();
  return timingSafeEqual(a, b);
}
