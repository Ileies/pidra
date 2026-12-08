// Who may call the bridge and which account a call acts for. The dashboard is the only caller: it
// proves itself with the shared `PIDRA_BRIDGE_SECRET` in `X-Pidra-Bridge-Secret`, and names the
// account its session verified in `X-Pidra-User`. Loopback binding is still the outer boundary
// (docs/security.md). No secret, no account, or a malformed one is a 401: nothing falls back to the owner.
import type { Context, MiddlewareHandler } from "hono";
import { requireTenantId, type TenantId } from "../db/tenant-id";
import { HttpError } from "../util/errors";
import { secretAuthorized } from "./shared-secret";

export const ACCOUNT_HEADER = "X-Pidra-User";
export const SECRET_HEADER = "X-Pidra-Bridge-Secret";

/** A configured secret shorter than this is treated as not configured (`openssl rand -hex 32` makes 64). */
export const MIN_SECRET_LENGTH = 32;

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

/**
 * Refuses every other request that does not carry the shared secret, and every request at all while
 * the secret is unset or too short (fail closed). Runs before `requireAccount`, so an unauthenticated
 * caller learns nothing about accounts.
 */
export const requireBridgeSecret: MiddlewareHandler = async (c, next) => {
  if (!ACCOUNT_FREE.has(c.req.path)) {
    const configured = process.env.PIDRA_BRIDGE_SECRET;
    if (!configured || configured.length < MIN_SECRET_LENGTH) {
      throw new HttpError(`The bridge has no PIDRA_BRIDGE_SECRET of at least ${MIN_SECRET_LENGTH} characters`, 401);
    }
    if (!secretAuthorized(configured, c.req.header(SECRET_HEADER))) throw new HttpError("Unauthorized", 401);
  }
  await next();
};

/** Refuses every other request without an account before any handler validates or runs, so a bad body can never mask the 401. */
export const requireAccount: MiddlewareHandler = async (c, next) => {
  if (!ACCOUNT_FREE.has(c.req.path)) bridgeUser(c);
  await next();
};
