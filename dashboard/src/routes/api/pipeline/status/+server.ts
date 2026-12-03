import { isDateKey } from "$pipeline/util/ids";
import { isLocalDate } from "$pipeline/util/time";
import { requestUser } from "#lib/server/requestUser.js";
import { loadTenantPipelineStatus } from "#lib/server/tenantPipelineStatus.js";
import type { RequestHandler } from "./$types";

/**
 * Live pipeline status for one day (C7).
 *
 * The report page used to say "reload the page in a few minutes" and "reload in ~5 min" while
 * /context-builder, in the same codebase, already polled and drew progress bars. This is what
 * the report polls instead, so the briefing appears when it is ready.
 *
 * `hasReport` is the signal the page actually waits on: a run can be marked completed a moment
 * before the row is readable, and it is the report the reader wants, not the run. The reply never
 * carries step error text.
 */
export const GET: RequestHandler = async ({ url, locals }) => {
  const user = requestUser(locals);
  const date = url.searchParams.get("date") ?? "";
  if (!isDateKey(date)) return Response.json({ error: "Invalid date" }, { status: 400 });
  if (date.startsWith("0000-") || !isLocalDate(date)) return Response.json({ error: "Invalid date" }, { status: 400 });

  return Response.json(await loadTenantPipelineStatus(user, date));
};
