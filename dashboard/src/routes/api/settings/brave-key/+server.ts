import type { RequestHandler } from "./$types";
import { readJson } from "#lib/server/form.js";
import { hasBraveKey, saveBraveKey, SettingsError } from "#lib/server/settings.js";

/**
 * The account's own Brave API key on `/settings`. Write-only: both methods answer `{ stored }` and the
 * key itself is never sent back. PUT with an empty key removes it, which turns the news off.
 */

export const GET: RequestHandler = async ({ locals }) => {
  const user = (locals.session ?? locals.fixtureTenantSession)!.user;
  return Response.json({ stored: await hasBraveKey(user) });
};

export const PUT: RequestHandler = async ({ request, locals }) => {
  const user = (locals.session ?? locals.fixtureTenantSession)!.user;
  const { key } = await readJson<{ key: unknown }>(request);
  try {
    return Response.json({ stored: await saveBraveKey(user, key) });
  } catch (err) {
    if (err instanceof SettingsError) return Response.json({ error: err.message }, { status: 400 });
    throw err;
  }
};
