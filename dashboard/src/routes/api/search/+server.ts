import type { RequestHandler } from "./$types";
import { requestUser } from "#lib/server/requestUser.js";
import { search } from "#lib/server/search.js";

/**
 * What the command palette calls (D8). The UI knows nothing about how the ranking was produced,
 * which is what keeps the parked semantic version an addition rather than a rewrite (§12).
 */
export const GET: RequestHandler = async ({ url, locals }) => {
  const user = requestUser(locals);
  const query = (url.searchParams.get("q") ?? "").trim();
  if (query.length < 2) return Response.json({ hits: [] });

  return Response.json({ hits: await search(user, query, { limit: 20 }) });
};
