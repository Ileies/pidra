import type { RequestHandler } from "./$types";
import { finishBetaAccess } from "#lib/server/localBetaAccess.js";
export const POST: RequestHandler = finishBetaAccess;
