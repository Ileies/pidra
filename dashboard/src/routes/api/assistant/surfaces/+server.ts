import type { RequestHandler } from "./$types";
import { bridgeProxy } from "#lib/server/bridge.js";
import { requestUser } from "#lib/server/requestUser.js";

// Fetched when the widget is first opened rather than in a layout load: the surface registry is
// nice to have, and a dead bridge must not take every dashboard page down with it.
export const GET: RequestHandler = ({ locals }) => bridgeProxy(requestUser(locals), "/api/assistant/surfaces");
