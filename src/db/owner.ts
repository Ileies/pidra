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

/**
 * Whether `user` is the owner account. Credentials that live in the process environment (Google
 * Calendar and Tasks, Keep, GitHub, the system mailbox, the news home) belong to the owner alone:
 * code that reaches for one asks this first, so another account never reads or acts through them.
 * Unlike `ownerUserId()` it never throws: with no owner configured, nobody is the owner.
 */
export function isOwnerAccount(user: TenantId): boolean {
  const raw = process.env.PIDRA_OWNER_USER_ID?.trim().toLowerCase();
  return !!raw && raw === user;
}
