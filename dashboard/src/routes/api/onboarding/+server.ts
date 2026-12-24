import type { RequestHandler } from "./$types";
import { onboardingState } from "#lib/server/onboarding.js";
import { requestUser } from "#lib/server/requestUser.js";

/** What the signed-in account has set up so far, for the report page of an account without a first briefing. Counts only. */
export const GET: RequestHandler = async ({ locals }) =>
  Response.json(await onboardingState(requestUser(locals)), { headers: { "cache-control": "private, no-store" } });
