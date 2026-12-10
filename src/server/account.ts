// Who may call the bridge and which account a call acts for. The dashboard is the only caller: each
// call carries `X-Pidra-Bridge-Token`, signed with the shared `PIDRA_BRIDGE_SECRET`, naming the account
// its session verified and good for one method and path for a few seconds (./bridge-token.ts). The
// account comes only from a verified token, never from a header or body. Loopback binding is still
// the outer boundary (docs/security.md). No token, a bad one, or no secret is a 401: nothing falls
// back to the owner.
import type { Context, MiddlewareHandler } from "hono";
import { requireTenantId, type TenantId } from "../db/tenant-id";
import { HttpError } from "../util/errors";
import { verifyBridgeToken } from "./bridge-token";

export const TOKEN_HEADER = "X-Pidra-Bridge-Token";

/** A configured secret shorter than this is treated as not configured (`openssl rand -hex 32` makes 64). */
export const MIN_SECRET_LENGTH = 32;

/** Set by `requireBridgeToken` once a token verified; `bridgeUser` reads it back. */
const ACCOUNT_KEY = "bridgeAccount";

/** The account of this request, from its verified token. Throws a 401 `HttpError` when none verified. */
export function bridgeUser(c: Context): TenantId {
  try {
    return requireTenantId(c.get(ACCOUNT_KEY));
  } catch {
    throw new HttpError("The request names no account", 401);
  }
}

/** Paths that act for nobody: the health probe, the static surface registry and the SMS webhook (its own secret). */
const ACCOUNT_FREE = new Set(["/api/health", "/api/assistant/surfaces", "/webhook/sms"]);

/**
 * Refuses every other request without a valid token, and every request at all while the secret is
 * unset or too short (fail closed). One 401 for every kind of bad token, so a caller learns nothing
 * about accounts. On success the verified account is stored for `bridgeUser`.
 */
export const requireBridgeToken: MiddlewareHandler = async (c, next) => {
  if (!ACCOUNT_FREE.has(c.req.path)) {
    const configured = process.env.PIDRA_BRIDGE_SECRET;
    if (!configured || configured.length < MIN_SECRET_LENGTH) {
      throw new HttpError(`The bridge has no PIDRA_BRIDGE_SECRET of at least ${MIN_SECRET_LENGTH} characters`, 401);
    }
    const account = verifyBridgeToken(configured, c.req.header(TOKEN_HEADER), c.req.method, c.req.url);
    if (account === null) throw new HttpError("Unauthorized", 401);
    c.set(ACCOUNT_KEY, account);
  }
  await next();
};

/** Refuses every non-exempt request whose token named no valid account, before any handler validates a body, so a bad body can never mask the 401. */
export const requireAccount: MiddlewareHandler = async (c, next) => {
  if (!ACCOUNT_FREE.has(c.req.path)) bridgeUser(c);
  await next();
};
