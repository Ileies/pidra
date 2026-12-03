import type { RequestHandler } from "./$types";
import { dev } from "$app/env";
import { readJson } from "#lib/server/form.js";
import { loadSettings, saveLanguages, SettingsError } from "#lib/server/settings.js";

/**
 * The language fields on `/settings`. That page is mirrored (`ssr = false`, no server load), so it
 * reads and writes these through the network layer instead of a form action. `saveLanguages`
 * accepts a code only if it is on the allowlist in `src/config/languages.ts`.
 */

export const GET: RequestHandler = async ({ locals }) => {
  if (dev && locals?.fixtureTenantSession) {
    const { loadTenantLanguages } = await import("#lib/server/tenantSettings.js");
    return Response.json(await loadTenantLanguages(locals.fixtureTenantSession.user));
  }
  return Response.json(await loadSettings());
};

export const PATCH: RequestHandler = async ({ request, locals }) => {
  const body = await readJson<{ uiLanguage: unknown; contentLanguage: unknown }>(request);
  try {
    const input = { uiLanguage: body.uiLanguage, contentLanguage: body.contentLanguage };
    if (dev && locals?.fixtureTenantSession) {
      const { saveTenantLanguages } = await import("#lib/server/tenantSettings.js");
      return Response.json(await saveTenantLanguages(locals.fixtureTenantSession.user, input));
    }
    return Response.json(await saveLanguages(input));
  } catch (err) {
    if (err instanceof SettingsError) return Response.json({ error: err.message }, { status: 400 });
    throw err;
  }
};
