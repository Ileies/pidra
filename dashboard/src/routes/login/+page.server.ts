import type { PageServerLoad } from "./$types";
import { redirect } from "@sveltejs/kit";
import { hasCredentials, rpConfig } from "#lib/server/auth.js";
import { ownerUserId } from "$pipeline/db/owner";

/**
 * Mirror image of `/setup`'s redirect: no credentials yet sends the reader to bootstrap a passkey.
 * The query is also what makes this page need the connection like every other `ONLINE_ONLY` entry
 * (without a load the form would render the same offline and the tap would hang).
 *
 * Scoped to the current `rpID`: dev (`localhost`) and prod share `auth_credentials`, so an
 * unscoped check would see prod's passkey and never bootstrap dev.
 */
export const load: PageServerLoad = async ({ locals }) => {
  if (locals?.fixtureTenantLogin) return {fixtureSignIn:true,fixtureBeta:!!locals.fixtureBetaAccounts};
  // First install only: an owner without a passkey sends the reader to the `/setup` bootstrap. The
  // sign-in itself names no account (a passkey finds it), so a deployment without PIDRA_OWNER_USER_ID
  // simply skips this redirect instead of failing the page.
  const owner = process.env.PIDRA_OWNER_USER_ID ? ownerUserId() : null;
  if (owner && !(await hasCredentials(owner, rpConfig().rpID))) redirect(303, "/setup");
};
