// Short-lived signed token the dashboard sends the bridge instead of a static secret plus an account header.
// It carries the account and is bound to one method and path, so a captured token replays nowhere else.
import { createHmac, timingSafeEqual } from "node:crypto";

/** A token is valid this long after it is minted. The dashboard mints one per bridge call. */
export const TOKEN_TTL_SECONDS = 30;

const VERSION = "v1";

/** The HMAC input: the account, expiry, method and URL pathname the token is good for, domain-separated. */
function signature(secret: string, account: string, exp: number, method: string, pathname: string): Buffer {
  return createHmac("sha256", secret).update(["pidra-bridge-token", VERSION, account, exp, method.toUpperCase(), pathname].join("\n")).digest();
}

/** `url` is the full bridge URL; the pathname is what the token binds, so the query string may differ. */
export function mintBridgeToken(secret: string, account: string, method: string, url: string, nowMs = Date.now()): string {
  const exp = Math.floor(nowMs / 1000) + TOKEN_TTL_SECONDS;
  const mac = signature(secret, account, exp, method, new URL(url).pathname).toString("base64url");
  return `${VERSION}.${account}.${exp}.${mac}`;
}

/**
 * The account a valid token names, or null for anything else (absent, malformed, expired, issued for
 * another method or path, wrong signature). Reads nothing from the request except the arguments, and
 * never throws: a caller answers every null with the same 401.
 */
export function verifyBridgeToken(secret: string, token: string | undefined, method: string, url: string, nowMs = Date.now()): string | null {
  const parts = token?.split(".");
  if (!parts || parts.length !== 4 || parts[0] !== VERSION) return null;
  const [, account, expText, mac] = parts as [string, string, string, string];
  const exp = Number(expText);
  const now = Math.floor(nowMs / 1000);
  // An expiry further out than one TTL was not minted by `mintBridgeToken` with this clock.
  if (!Number.isInteger(exp) || exp < now || exp > now + TOKEN_TTL_SECONDS) return null;
  const given = Buffer.from(mac, "base64url");
  const expected = signature(secret, account, exp, method, new URL(url).pathname);
  return given.length === expected.length && timingSafeEqual(given, expected) ? account : null;
}
