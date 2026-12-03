import type { RequestHandler } from "./$types";
import { readJson } from "#lib/server/form.js";
import { loadSettings, saveLanguages, SettingsError } from "#lib/server/settings.js";

/**
 * The language fields on `/settings`. That page is mirrored (`ssr = false`, no server load), so it
 * reads and writes these through the network layer instead of a form action. `saveLanguages`
 * accepts a code only if it is on the allowlist in `src/config/languages.ts`.
 */

export const GET: RequestHandler = async ({ locals }) => {
  const user = (locals.session ?? locals.fixtureTenantSession)!.user;
  return Response.json(await loadSettings(user));
};

export const PATCH: RequestHandler = async ({ request, locals }) => {
  const user = (locals.session ?? locals.fixtureTenantSession)!.user;
  const body = await readJson<{ uiLanguage: unknown; contentLanguage: unknown }>(request);
  try {
    const input = { uiLanguage: body.uiLanguage, contentLanguage: body.contentLanguage };
    return Response.json(await saveLanguages(user, input));
  } catch (err) {
    if (err instanceof SettingsError) return Response.json({ error: err.message }, { status: 400 });
    throw err;
  }
};
