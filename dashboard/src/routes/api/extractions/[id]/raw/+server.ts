import { json } from "@sveltejs/kit";
import { UUID_RE } from "#lib/ids.js";
import { requestUser } from "#lib/server/requestUser.js";
import { loadTenantRawContent } from "#lib/server/tenantExtractions.js";

/**
 * The stored body of one extraction's source item, read on demand by the detail page's "Fetch
 * contents" button. It stays out of the offline mirror and out of `GET /api/extractions` on
 * purpose (`docs/offline-mode.md`), so it is only ever held in the page that asked for it and is
 * dropped with it: `no-store` keeps the browser and the service worker from keeping a copy too.
 */
export const GET = async ({ params, locals }) => {
  const user = requestUser(locals);
  const id = params.id;
  if (!UUID_RE.test(id)) return json({ error: "Invalid extraction id" }, { status: 400 });

  const item = await loadTenantRawContent(user, id);
  return item ? json(item, { headers: { "Cache-Control": "no-store" } }) : json({ error: "Not found" }, { status: 404 });
};
