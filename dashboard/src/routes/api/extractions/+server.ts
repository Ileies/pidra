import { json } from "@sveltejs/kit";
import { parseIds } from "#lib/ids.js";
import { loadTenantExtractions } from "#lib/server/tenantExtractions.js";
import { loadExtractions } from "#lib/server/extractions.js";

/**
 * Live read of extractions by id, for the detail page when the mirror does not hold them. The
 * mirror only carries items a report cites within the last MIRROR_DAYS, while `/sources/[name]`
 * links every delivery, including filtered ones and ones from older days.
 */
export const GET = async ({ url, locals }) => {
  const ids = parseIds(url.searchParams.get("ids") ?? "");
  if (ids.length === 0) return json({ items: [] }, { status: 400 });
  const user = locals?.fixtureTenantSession?.user;
  const items = user
    ? await loadTenantExtractions(user, ids)
    : await loadExtractions(ids, { withRawContent: false });
  return json({ items });
};
