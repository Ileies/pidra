import type { RequestHandler } from "./$types";
import { beginBetaAccess } from "#lib/server/localBetaAccess.js";
export const POST: RequestHandler = beginBetaAccess;
