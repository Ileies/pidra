import type { RequestHandler } from "./$types";
import { beginJoin } from "#lib/server/joinAccess.js";
export const POST: RequestHandler = beginJoin;
