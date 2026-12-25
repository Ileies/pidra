import type { RequestHandler } from "./$types";
import { readJson } from "#lib/server/form.js";
import { loadHome, saveHome, SettingsError } from "#lib/server/settings.js";

/**
 * The news home on `/settings`, read and written through the network layer for the same reason as
 * the languages in `../+server.ts`. PUT replaces the whole home; no country clears it. Answers
 * `{ home: null }` when none is stored, also for the owner, whose `NEWS_HOME_*` fallback stays server-side.
 */

export const GET: RequestHandler = async ({ locals }) => {
  const user = (locals.session ?? locals.fixtureTenantSession)!.user;
  return Response.json({ home: await loadHome(user) });
};

export const PUT: RequestHandler = async ({ request, locals }) => {
  const user = (locals.session ?? locals.fixtureTenantSession)!.user;
  const body = await readJson<{ country: unknown; city: unknown; region: unknown; alsoCountries: unknown }>(request);
  try {
    return Response.json({ home: await saveHome(user, body) });
  } catch (err) {
    if (err instanceof SettingsError) return Response.json({ error: err.message }, { status: 400 });
    throw err;
  }
};
