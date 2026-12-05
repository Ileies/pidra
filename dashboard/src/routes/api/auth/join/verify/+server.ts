import type { RequestHandler } from "./$types";
import { finishJoin } from "#lib/server/joinAccess.js";
export const POST: RequestHandler = finishJoin;
