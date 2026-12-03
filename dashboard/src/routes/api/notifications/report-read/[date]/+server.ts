import { dev } from "$app/env";
import { isDateKey } from "$pipeline/util/ids";
import { error } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import { acknowledgeNotification, acknowledgeTenantReport, reportNotificationKey } from "#lib/server/notifications.js";

// Read receipt for a report (posted by `useReadReceipt` on reaching the end); clears its unread
// badge in /api/nav-badges.
export const POST: RequestHandler = async ({ params, locals }) => {
  if (!isDateKey(params.date)) error(400, "Invalid report date.");
  if (dev && locals?.fixtureTenantSession) await acknowledgeTenantReport(locals.fixtureTenantSession.user, params.date);
  else await acknowledgeNotification(reportNotificationKey(params.date));
  return new Response(null, { status: 204 });
};
