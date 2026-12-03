import { isDateKey } from "$pipeline/util/ids";
import { error } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import { acknowledgeTenantReport } from "#lib/server/notifications.js";

// Read receipt for a report (posted by `useReadReceipt` on reaching the end); clears its unread
// badge in /api/nav-badges.
export const POST: RequestHandler = async ({ params, locals }) => {
  if (!isDateKey(params.date)) error(400, "Invalid report date.");
  const user = (locals.session ?? locals.fixtureTenantSession)!.user;
  await acknowledgeTenantReport(user, params.date);
  return new Response(null, { status: 204 });
};
