import type { RequestHandler } from "./$types";
import { error, redirect } from "@sveltejs/kit";
import { isMailOAuthProvider } from "$pipeline/ingest/mail-oauth";
import { completeMailOAuth } from "#lib/server/mailOAuth.js";

/**
 * `GET /settings/email-accounts/oauth/<provider>/callback`: the redirect URI registered with Google or Microsoft. Behind the session
 * gate like every route (the top-level redirect back from the provider carries the `Lax` cookie). It redeems the code and always
 * redirects to the accounts page with a notice code, so `code` and `state` never stay in the address bar or history.
 */
export const GET: RequestHandler = async ({ params, url, locals }) => {
  if (!isMailOAuthProvider(params.provider)) error(404, "Not found");
  const notice = await completeMailOAuth(locals.session!.user, params.provider, {
    state: url.searchParams.get("state"),
    code: url.searchParams.get("code"),
    error: url.searchParams.get("error"),
  });
  redirect(303, `/settings/email-accounts?oauth=${notice}`);
};
