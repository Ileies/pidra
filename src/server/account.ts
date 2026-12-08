// Which account a bridge request acts for. The dashboard is the only caller: it sends the account
// its session verified in `X-Pidra-User`, and the bridge trusts that because it is bound to
// loopback (docs/security.md). No header, or a malformed one, is a 401: nothing falls back to the owner.
import type { Context, MiddlewareHandler } from "hono";
import { requireTenantId, type TenantId } from "../db/tenant-id";
import { HttpError } from "../util/errors";

export const ACCOUNT_HEADER = "X-Pidra-User";

/** The account of this request, from the dashboard's verified session. Throws a 401 `HttpError` without one. */
export function bridgeUser(c: Context): TenantId {
  try {
    return requireTenantId(c.req.header(ACCOUNT_HEADER)?.trim());
  } catch {
    throw new HttpError("The request names no account", 401);
  }
}

/** Paths that act for nobody: the health probe, the static surface registry and the SMS webhook (its own secret). */
const ACCOUNT_FREE = new Set(["/api/health", "/api/assistant/surfaces", "/webhook/sms"]);

/** Refuses every other request without an account before any handler validates or runs, so a bad body can never mask the 401. */
export const requireAccount: MiddlewareHandler = async (c, next) => {
  if (!ACCOUNT_FREE.has(c.req.path)) bridgeUser(c);
  await next();
};
