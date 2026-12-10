// CSRF gate for the dashboard: refuses a state-changing request whose Origin is not this app's own.
// SvelteKit's built-in check only covers form content types, so JSON APIs and /api/auth/* need this.

const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * True when a write must be refused as cross-site. Every browser sends `Origin` on a non-GET fetch or
 * form post, so a mismatch is a page on another site; the request's own origin and the configured
 * public one (`rpConfig().origin`, the one nginx's TLS terminates for) are both ours. Without `Origin`
 * only `Sec-Fetch-Site: same-origin` or `none` passes, and a request with neither header is refused
 * too: no browser sends a write without one of them, and nothing but a browser calls the dashboard
 * (the SMS webhook goes to the bridge). GET, HEAD and OPTIONS are never refused; reads must not
 * change state anywhere.
 */
export function isCrossSiteWrite(request: Request, requestOrigin: string, publicOrigin: string): boolean {
  if (!WRITES.has(request.method)) return false;
  const origin = request.headers.get("origin");
  if (origin !== null) return origin !== requestOrigin && origin !== publicOrigin;
  const site = request.headers.get("sec-fetch-site");
  return site !== "same-origin" && site !== "none";
}
