import { json } from "@sveltejs/kit";
import { parseIds } from "#lib/ids.js";
import { requestUser } from "#lib/server/requestUser.js";
import { loadTenantExtractions } from "#lib/server/tenantExtractions.js";

/**
 * Live read of extractions by id, for the detail page when the mirror does not hold them. The
 * mirror only carries items a report cites within the last MIRROR_DAYS, while `/sources/[name]`
 * links every delivery, including filtered ones and ones from older days.
 */
export const GET = async ({ url, locals }) => {
  const user = requestUser(locals);
  const ids = parseIds(url.searchParams.get("ids") ?? "");
  if (ids.length === 0) return json({ items: [] }, { status: 400 });
  return json({ items: await loadTenantExtractions(user, ids) });
};
