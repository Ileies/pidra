import type { RequestHandler } from "./$types";
import { requestUser } from "#lib/server/requestUser.js";
import { loadTenantNavCounts } from "#lib/server/tenantNavBadges.js";

/**
 * Pulled out of +layout.server.ts. Kept as a real endpoint rather than a
 * request-scoped export because the root layout wraps every route: a server load there would force
 * a __data.json round trip on every client-side navigation, even to a mirrored page whose own load
 * has gone client-only, which defeats the one cached shell that boots any mirrored path offline.
 *
 * Questions are counted the same way `/questions` counts its heading, so the two cannot disagree.
 * Reports and runs are projections with an acknowledgement row, not mutable notification copies.
 */
export const GET: RequestHandler = async ({ locals }) => {
  const { questions, skills, reports, runs } = await loadTenantNavCounts(requestUser(locals));
  return Response.json({
    hasPendingQuestions: questions > 0,
    navBadges: { "/": reports, "/questions": questions, "/runs": runs, "/skills": skills } as Record<string, number>,
  });
};
