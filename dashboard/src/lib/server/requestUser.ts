// The account a request acts for: the gate's verified session, or the dev-only fixture's resolved one.
import { error } from "@sveltejs/kit";
import type { TenantId } from "$pipeline/db/tenant-id";

/** Never from a body, param or cookie value: only what `hooks.server.ts` verified. 401 when there is none. */
export function requestUser(locals: Pick<App.Locals, "session" | "fixtureTenantSession">): TenantId {
  const user = locals.fixtureTenantSession?.user ?? locals.session?.user;
  if (!user) error(401, "Not signed in");
  return user;
}
