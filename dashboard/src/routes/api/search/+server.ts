import { dev } from "$app/env";
import type { RequestHandler } from "./$types";
import { search, searchTenant } from "#lib/server/search.js";

/**
 * What the command palette calls (D8). The UI knows nothing about how the ranking was produced,
 * which is what keeps the parked semantic version an addition rather than a rewrite (§12).
 */
export const GET: RequestHandler = async ({ url, locals }) => {
  const query = (url.searchParams.get("q") ?? "").trim();
  if (query.length < 2) return Response.json({ hits: [] });

  const hits = dev && locals?.fixtureTenantSession
    ? await searchTenant(locals.fixtureTenantSession.user, query, { limit: 20 })
    : await search(query, { limit: 20 });
  return Response.json({ hits });
};
