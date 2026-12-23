import type { Handle } from "@sveltejs/kit/hooks";
import { building, dev } from "$app/env";
import { installShutdownHandlers } from "#lib/server/shutdown.js";
import { MIRRORED_ROUTES } from "#lib/offline/tiers.js";
import { loginUrl } from "#lib/loginUrl.js";
import { SESSION_COOKIE, rpConfig, validateSession } from "#lib/server/auth.js";
import { isCrossSiteWrite } from "#lib/server/originCheck.js";
import { requireTenantId } from "$pipeline/db/tenant-id";
import { AUTH_ORIGIN, AUTH_RP_ID, DATABASE_URL } from "$app/env/private";
import { localProfileMode } from "#lib/offline/profile-mode.js";
import { LOCAL_SHELL_STAMP, LOCAL_WORKER_PATH, fixtureProfileWorker } from "#lib/server/offline/fixtureProfileWorker.js";
import { isFixtureShell, isLocalFixture, localFixtureLoginMode, localTenantRouteMode } from "#lib/server/offline/localTenantRoute.js";

/*
 * Server hooks, in order: shutdown handlers (module load), the cross-site write check
 * (`lib/server/originCheck.ts`), the auth gate, the offline stamps
 * (`x-pidra`, `x-pidra-shell`; read by `lib/offline/net.ts`, `guard.ts` and `sw/cache.ts`) and the
 * security headers. Sessions: `lib/server/auth.ts`.
 */

// Module load runs once at server start, before any request. Skipped in dev (Vite handles
// signals) and during the build (must not install a process handler).
if (!building && !dev) installShutdownHandlers();

/**
 * The auth gate: `pidra.de` is public, so this is all that stands between the internet and the
 * briefing archive. A hard-coded allowlist rather than a per-route flag, so a route that falls
 * through by omission (new page, typo) is "requires login", never "public". `/setup` is listed
 * although not truly public: it self-gates inside the route (setup token before any credential
 * exists, `locals.session` after).
 */
const PUBLIC_EXACT = new Set(["/login", "/join", "/setup", "/privacy", "/terms", "/manifest.webmanifest", "/service-worker.js", "/api/health"]);
const PUBLIC_PREFIXES = ["/_app/", "/icons/", "/api/auth/"];

function isPublic(pathname: string): boolean {
  return PUBLIC_EXACT.has(pathname) || PUBLIC_PREFIXES.some((p) => pathname.startsWith(p));
}

// Set only by scripts/blackhole/run.ts's server spawn, never deployed: that suite points
// `DATABASE_URL` at a closed port, so `validateSession` could never succeed; a stub session
// stands in because its lanes test the offline layer, not login.
const BLACKHOLE_TEST = process.env.PIDRA_BLACKHOLE_TEST === "1";

export const handle: Handle = async ({ event, resolve }) => {
  // Before everything else, public routes included: a cross-site write never reaches a session lookup.
  if (!building && isCrossSiteWrite(event.request, event.url.origin, rpConfig().origin)) {
    return stamp(Response.json({ error: "cross_site_request" }, { status: 403 }), false);
  }
  // The isolated dev rehearsal handles only the explicit allowlist. No legacy session is forged;
  // a successful resolution puts the exact, independently verified account on this request.
  if (dev && !building) {
    const options = {
      dev, building, enable:process.env.PIDRA_TENANT_LOCAL_FIXTURE === "1",
      databaseUrl:DATABASE_URL, profile:localProfileMode, loginOrigin:AUTH_ORIGIN, loginRpId:AUTH_RP_ID,
      login:process.env.PIDRA_TENANT_LOGIN_FIXTURE === "1",
      access:process.env.PIDRA_TENANT_ACCESS_FIXTURE === "1",
    };
    const blocked = () => stamp(Response.json({ error: "local_fixture_unavailable" }, {
      status: 503, headers: { "cache-control": "private, no-store" },
    }), false);
    const login = localFixtureLoginMode(event,options);
    if (login === "blocked") return blocked();
    if (login === "fixture") {
      const { fixtureCredentialScope } = await import("#lib/server/fixtureLogin.js");
      const scope = fixtureCredentialScope();
      const beta = options.access ? (await import("#lib/server/localBetaAccess.js")).localBetaAccounts() : null;
      if ((!scope && !beta) || (options.access && !beta)) return blocked();
      event.locals.session = null;
      event.locals.fixtureTenantLogin = scope ?? new Map();
      event.locals.fixtureBetaAccounts = beta ?? undefined;
      const response = await resolve(event);
      const headers = new Headers(response.headers);
      headers.set("cache-control","private, no-store");
      if (event.route.id !== "/login" || event.isDataRequest || !response.ok
        || !headers.get("content-type")?.includes("text/html")) {
        return stamp(new Response(response.body,{status:response.status,headers}),false);
      }
      // Login must not install the legacy worker or become an offline shell cache candidate.
      // The local worker ignores /login and every auth API in all cases.
      const html = await fixtureHtml(response,headers);
      return html ? stamp(html,false,true) : blocked();
    }
    const mode = localTenantRouteMode(event,options);
    if (mode === "blocked") return blocked();
    if (mode === "fixture") {
      const { authorizeFixtureTenant, tagFixtureTenantResponse } = await import("#lib/server/offline/fixtureTenantRequest.js");
      const profileBootstrap = localProfileMode && event.route.id === "/api/offline/profile";
      const session = await authorizeFixtureTenant(event.request, event.cookies.get(SESSION_COOKIE), event.url.origin, profileBootstrap);
      if (session instanceof Response) return stamp(session, false);
      event.locals.session = null;
      event.locals.fixtureTenantSession = session;
      return stamp(tagFixtureTenantResponse(await resolve(event), session), false);
    }
    if (localProfileMode) {
      if (!isLocalFixture(event, options)) return blocked();
      event.locals.session = null;
      const name = event.url.pathname;
      if (name === LOCAL_WORKER_PATH && event.request.method === "GET") return stamp(fixtureProfileWorker(), false);
      if (isFixtureShell(event)) {
        if (event.isDataRequest) {
          // SvelteKit also calls this for pages which only declare form actions. These routes have
          // no server load (check-offline enforces this), so only anonymous route metadata returns.
          const metadata = await resolve(event);
          const headers = new Headers(metadata.headers);
          headers.set("cache-control", "private, no-store");
          headers.set("x-pidra-local-page-data", "1");
          return stamp(new Response(metadata.body, { status: metadata.status, headers }), false);
        }
        // The generic shell carries no private data. Replace the built-in legacy registration
        // only on the isolated origin. The scoped worker below never reads browser/remote user data.
        const shell = await resolve(event);
        if (!shell.ok || !shell.headers.get("content-type")?.includes("text/html")) return stamp(shell, false);
        const headers = new Headers(shell.headers);
        headers.set(LOCAL_SHELL_STAMP,"1");
        const html = await fixtureHtml(shell,headers);
        return html ? stamp(html,false,true) : blocked();
      }
      if (name === "/api/health" || name === "/privacy" || name === "/terms" || name === "/manifest.webmanifest"
        || name.startsWith("/_app/") || name.startsWith("/icons/")) {
        return stamp(await resolve(event), false);
      }
      return stamp(new Response(null, { status: 404, headers: { "cache-control": "private, no-store" } }), false);
    }
  }
  // The gate sits out the prerender crawl: a redirect returned there would be baked into a static
  // file that answers every future request for that path, session or not.
  event.locals.session = building
    ? null
    : BLACKHOLE_TEST
      ? { id: "blackhole-test", user: requireTenantId("00000000-0000-4000-8000-0000000000b0") }
      : await validateSession(event.cookies.get(SESSION_COOKIE));

  if (!building && !event.locals.session && !isPublic(event.url.pathname)) {
    if (event.url.pathname.toLowerCase().startsWith("/api/")) {
      return stamp(Response.json({ error: "unauthorized" }, { status: 401 }), false);
    }
    // Not `.search`: SvelteKit forbids reading it while prerendering.
    return stamp(new Response(null, { status: 303, headers: { location: loginUrl(event.url.pathname) } }), false);
  }

  // Server-rendered loads are replayed on hydration with headers filtered; `x-pidra` must survive
  // or the client would read its own replayed answer as "not pronix".
  // A signed-in document starts hidden (`data-applock`, app.css) until the root layout hydrates and
  // either shows the app lock or clears it, so server-rendered content never flashes before the PIN.
  let markLocked = !!event.locals.session;
  const response = await resolve(event, {
    filterSerializedResponseHeaders: (name) => name === "x-pidra",
    transformPageChunk: ({ html }) => {
      if (!markLocked || !html.includes("<html ")) return html;
      markLocked = false; // the root element is in the first chunk only
      return html.replace("<html ", "<html data-applock ");
    },
  });
  // `x-pidra-shell` marks the HTML of a mirrored route (ssr = false, so one document for all);
  // the worker caches the newest as its offline boot document.
  const shell =
    !event.isDataRequest &&
    MIRRORED_ROUTES.has(event.route.id ?? "") &&
    (response.headers.get("content-type") ?? "").includes("text/html");
  return stamp(response, shell);
};

async function fixtureHtml(response: Response, headers: Headers): Promise<Response | null> {
  const original = await response.text();
  const html = original.replace("navigator.serviceWorker.register('/service-worker.js', { type: 'module' })",
    `navigator.serviceWorker.register('${LOCAL_WORKER_PATH}', { scope: '/' })`);
  if (html === original) return null; // Refuse instead of installing the legacy worker.
  headers.delete("content-length");
  headers.delete("etag");
  headers.set("cache-control","private, no-store");
  return new Response(html,{status:response.status,headers});
}

/**
 * Defense in depth: the dashboard is internet-facing and renders model-derived HTML (DOMPurify in
 * `$lib/markdown.ts` is the real sanitiser; these headers are the backstop) and write actions have
 * no confirmation beyond the click, hence unconditional clickjacking protection.
 *
 * `RESOURCE_CSP` stays Report-Only because it can silently break a feature: flip `CSP_REPORT_ONLY`
 * to `false` after a day of real use shows no console violations.
 *
 * Prerendered pages (`/privacy`, `/terms`) are served by the adapter's static server and bypass
 * this hook entirely, so they get neither the gate nor these headers.
 */
const CSP_REPORT_ONLY = true;

/**
 * Hash of `app.html`'s inline service-worker registration script. Every inline script's hash must
 * be regenerated when its text changes (sha256 of the exact text between the tags, base64), or
 * `CSP_REPORT_ONLY` logs a violation; enforcing mode would block the script.
 */
// Hash of the replacement registration in the disposable fixture, never a production permission.
const FIXTURE_SW_REGISTER_HASH = "'sha256-JM/uRpTF/6PZgqkyKGfXGlnK5uqyED7meqYgoqqKy9A='";

const INLINE_SW_REGISTER_HASH = "'sha256-irp4nRjMQ4b/OArOsq5FzDBOYQAKoTeWljraTc8xqrA='";

/** Hash of `app.html`'s inline script that stashes `beforeinstallprompt`. */
const INLINE_INSTALL_PROMPT_HASH = "'sha256-hquMtZi0IFK1YGzqBD29Px5iqPtAd2h7x8lFP6X67PU='";

/** Hash of `app.html`'s theme script (applies the stored light/system choice before first paint). */
const INLINE_THEME_HASH = "'sha256-C72l7v7bAGyNBfas58GpcwxS2axkSdhtuoECMO9yYlo='";

const RESOURCE_CSP = [
  "default-src 'self'",
  `script-src 'self' ${INLINE_SW_REGISTER_HASH} ${INLINE_INSTALL_PROMPT_HASH} ${INLINE_THEME_HASH}`,
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  // The report player plays each spoken chapter from a blob URL it downloaded through net().
  "media-src 'self' blob:",
  "connect-src 'self'",
].join("; ");

function applySecurityHeaders(headers: Headers, fixtureWorker: boolean): void {
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  // Not `no-referrer`: that makes browsers send `Origin: null` on a native form post (mail OAuth start), which the CSRF
  // checks refuse. Other sites still get no referrer. `app.html` repeats this policy; keep both the same.
  headers.set("Referrer-Policy", "same-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), usb=(), payment=()");
  // Always enforced: nothing legitimately frames the app, loads a plugin or changes <base>.
  headers.append("Content-Security-Policy", "frame-ancestors 'none'; object-src 'none'; base-uri 'self'");
  const resourcePolicy = fixtureWorker
    ? RESOURCE_CSP.replace(INLINE_SW_REGISTER_HASH, FIXTURE_SW_REGISTER_HASH)
    : RESOURCE_CSP;
  headers.append(CSP_REPORT_ONLY ? "Content-Security-Policy-Report-Only" : "Content-Security-Policy", resourcePolicy);
}

function stamp(response: Response, shell: boolean, fixtureWorker = false): Response {
  const apply = (target: Response) => {
    target.headers.set("x-pidra", "1");
    if (shell) target.headers.set("x-pidra-shell", "1");
    applySecurityHeaders(target.headers,fixtureWorker);
    return target;
  };
  try {
    return apply(response);
  } catch {
    // A response passed through from `fetch` (the bridge proxies) has immutable headers.
    return apply(new Response(response.body, response));
  }
}
