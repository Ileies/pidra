// Explicit dev-only allowlist. Never enables a route in a production build.
import type { RequestEvent } from "@sveltejs/kit";

type Call = Pick<RequestEvent, "url" | "request" | "getClientAddress" | "route">;
type Mode = "legacy" | "fixture" | "blocked";
type Options = {
  dev: boolean; building: boolean; enable: boolean; databaseUrl: string; profile?: boolean;
  login?: boolean; loginOrigin?: string; loginRpId?: string; access?: boolean;
};

const ENDPOINTS = [
  { id: "/api/offline/snapshot", owns: /^\/api\/offline\/snapshot$/, methods: ["GET"] },
  { id: "/api/pipeline/status", owns: /^\/api\/pipeline\/status$/, methods: ["GET"] },
  { id: "/api/nav-badges", owns: /^\/api\/nav-badges$/, methods: ["GET"] },
  { id: "/api/search", owns: /^\/api\/search$/, methods: ["GET"] },
  { id: "/api/extractions", owns: /^\/api\/extractions$/, methods: ["GET"] },
  { id: "/api/extractions/[id]/raw", owns: /^\/api\/extractions\/[^/]+\/raw$/, methods: ["GET"] },
  { id: "/api/feedback", owns: /^\/api\/feedback$/, methods: ["POST"] },
  { id: "/api/settings", owns: /^\/api\/settings$/, methods: ["GET", "PATCH"] },
  { id: "/api/notifications/report-read/[date]", owns: /^\/api\/notifications\/report-read\/[^/]+$/, methods: ["POST"] },
];
const PROFILE_ENDPOINTS = [
  { id: "/api/offline/profile", owns: /^\/api\/offline\/profile$/, methods: ["GET"] },
  { id: "/api/notes/[...path]", owns: /^\/api\/notes(?:\/[^/]+(?:\/restore)?)?$/, methods: ["POST", "PATCH", "DELETE"] },
];

const LOGIN_ROUTES = new Map<string,string>([
  ["/login","GET"],
  ["/api/auth/webauthn/challenge","POST"],
  ["/api/auth/webauthn/verify","POST"],
  ["/api/auth/pin/verify","POST"],
]);

const ACCESS_ROUTES = new Map<string,string>([
  ["/api/auth/beta/challenge","POST"],["/api/auth/beta/verify","POST"],
]);

const PROFILE_SHELLS: Record<string, RegExp> = {
  "/": /^\/$/,
  "/notes": /^\/notes$/,
  "/[date]": /^\/\d{4}-\d{2}-\d{2}$/,
  "/[date]/detail/[ids]": /^\/\d{4}-\d{2}-\d{2}\/detail\/[^/]+$/,
};
const FIXTURE_LOGIN = /^tenant_fixture_[a-f0-9]{32}$/;
const FIXTURE_DB = /^\/t_[a-f0-9]{16}$/;
const LOOPBACK_ADDRS = new Set(["127.0.0.1", "::ffff:127.0.0.1", "::1"]);

function isFixtureLoginOrigin(event: Call, options: Options): boolean {
  // WebAuthn requires a domain (Chromium rejects an IP as RP ID). Permit just this
  // explicitly configured localhost origin in the sign-in rehearsal, never a LAN hostname.
  return options.profile === true && options.login === true && options.loginRpId === "localhost" && event.url.hostname === "localhost"
    && event.url.origin === options.loginOrigin;
}

export function isLocalFixture(event: Call, options: Options): boolean {
  if (options.building || !options.dev || !options.enable
    || !(event.url.hostname === "127.0.0.1" || isFixtureLoginOrigin(event,options))) return false;
  try {
    const db = new URL(options.databaseUrl);
    return ["postgres:", "postgresql:"].includes(db.protocol)
      && db.hostname === "127.0.0.1" && db.port !== ""
      && FIXTURE_LOGIN.test(db.username) && FIXTURE_DB.test(db.pathname)
      && !db.password && !db.search && !db.hash && LOOPBACK_ADDRS.has(event.getClientAddress());
  } catch { return false; }
}

/** These pages load browser-only data. Never run their old server actions in the profile fixture. */
export function isFixtureShell(event: Call): boolean {
  return event.request.method === "GET" && !!event.route.id && PROFILE_SHELLS[event.route.id]?.test(event.url.pathname) === true;
}

/** Header/URL parameters never select the fixture. Invalid opt-in fails before opening either pool. */
export function localTenantRouteMode(event: Call, options: Options): Mode {
  if (options.building || !options.dev || !options.enable) return "legacy";
  const route = [...ENDPOINTS, ...PROFILE_ENDPOINTS].find((item) => event.route.id === item.id || item.owns.test(event.url.pathname));
  if (!route) return "legacy";
  if (PROFILE_ENDPOINTS.includes(route) && !options.profile) return "blocked";
  // If the router recognizes an alias/normalized URL, it still must not fall through to legacy.
  if (!isLocalFixture(event, options) || event.route.id !== route.id || !route.owns.test(event.url.pathname)
    || !route.methods.includes(event.request.method)) return "blocked";
  if (route.id === "/api/notes/[...path]") {
    const tail = event.url.pathname.slice("/api/notes".length);
    const method = event.request.method;
    if ((tail === "" || tail.endsWith("/restore")) ? method !== "POST" : !["PATCH", "DELETE"].includes(method)) return "blocked";
  }
  return "fixture";
}

/** Sign-in is the only pre-auth path, separate from already authenticated fixture APIs. */
export function localFixtureLoginMode(event: Call, options: Options): Mode {
  if (options.building || !options.dev || !options.login) return "legacy";
  const routes = options.access ? new Map([...LOGIN_ROUTES,...ACCESS_ROUTES]) : LOGIN_ROUTES;
  const route = event.route.id && routes.has(event.route.id) ? event.route.id : event.url.pathname;
  const method = routes.get(route);
  if (!method) return "legacy";
  if (event.route.id !== route || event.url.pathname !== route || event.request.method !== method
    || !isFixtureLoginOrigin(event,options) || !isLocalFixture(event,options)
    || (method === "POST" && event.request.headers.get("origin") !== event.url.origin)) return "blocked";
  return "fixture";
}
