// Dev-only local fixture response of the offline snapshot: the same `assemble(user)` as the live
// route, answered in full with the verified profile header, no ETag or shared server cache.
import { PROFILE_HEADER, profileMatchesVerifiedUser } from "#lib/offline/profile-transport.js";
import type { TenantId } from "$pipeline/db/tenant-id";
import { assemble } from "./snapshot.js";

/** Authenticated full response for the offline profile pilot. Stale identity gets nothing. */
export async function tenantSnapshotResponse(request: Request, verified: TenantId | null): Promise<Response> {
  const headers = { "cache-control": "private, no-store", "x-pidra": "1" };
  if (!verified) return Response.json({ error: "unauthorized" }, { status: 401, headers });
  if (!profileMatchesVerifiedUser(request.headers, verified)) {
    return Response.json({ error: "profile_changed" }, { status: 409, headers });
  }
  return Response.json(await assemble(verified), { headers: { ...headers, [PROFILE_HEADER]: verified } });
}
