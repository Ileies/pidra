// The single-owner identity seam: while PIDRA has one account, code that has no request or job
// identity yet (job entry points, the one-owner login) takes it from PIDRA_OWNER_USER_ID.
import { requireTenantId, type TenantId } from "./tenant-id";

/**
 * The only account of the single-owner deployment. Explicit and fail-closed: unset or malformed
 * throws, never falls back to an ambient database setting. Callers pass the result into the
 * scoped helpers (`withPipelineUser`, `userQuery`); nothing may read `app.user_id` implicitly.
 * Replace the call sites, not this function's contract, when accounts come from sessions and jobs.
 */
export function ownerUserId(): TenantId {
  const raw = process.env.PIDRA_OWNER_USER_ID;
  if (!raw) throw new Error("PIDRA_OWNER_USER_ID is not set");
  return requireTenantId(raw.trim());
}
