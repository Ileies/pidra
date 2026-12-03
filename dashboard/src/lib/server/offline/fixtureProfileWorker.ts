// Served only by the validated loopback fixture. Cache anonymous application code/HTML, not any
// authenticated response or account data. The offline account store is opened only by the page.
export const LOCAL_WORKER_PATH = "/api/offline/local-worker.js";
export const LOCAL_SHELL_STAMP = "x-pidra-local-shell";

export function fixtureProfileWorker(): Response {
  // Kept plain (no Vite development import graph in the worker itself).
  return new Response(`
    const CACHE = "pidra-local-fixture-shell-v1";
    const SHELL = "/api/offline/cached-fixture-shell";
    const PAGES = /^\\/(?:notes|\\d{4}-\\d{2}-\\d{2}(?:\\/detail\\/[^/]+)?)?$/;
    const DESTINATIONS = new Set(["script", "style", "font", "image", "manifest"]);
    const STATIC = /^\\/(?:src\\/|@vite\\/|@id\\/|@fs\\/|node_modules\\/|_app\\/|\\.svelte-kit\\/generated\\/dev\\/client\\/|\\.svelte-kit\\/generated\\/dev\\/env\\/public\\/client\\.js$|icons\\/|manifest\\.webmanifest$)/;
    self.addEventListener("install", () => self.skipWaiting());
    self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
    async function keepIfSafe(request, key, safe) {
      const cache = await caches.open(CACHE).catch(() => null);
      const prior = await cache?.match(key);
      try {
        const response = prior ? await fetch(request, { signal: AbortSignal.timeout(3500) }) : await fetch(request);
        if (response.ok && !response.redirected && safe(response)) {
          await cache?.put(key, response.clone()).catch(() => {});
        }
        return response;
      } catch (error) {
        if (prior) return prior;
        throw error;
      }
    }
    self.addEventListener("fetch", (event) => {
      const request = event.request;
      const url = new URL(request.url);
      if (request.method !== "GET" || url.origin !== self.location.origin) return;
      if (request.mode === "navigate" && PAGES.test(url.pathname)) {
        event.respondWith(keepIfSafe(request, SHELL, (reply) => reply.headers.get("x-pidra-local-shell") === "1"));
        return;
      }
      if (url.pathname.endsWith("/__data.json")) {
        const page = url.pathname.slice(0, -"/__data.json".length) || "/";
        if (PAGES.test(page)) {
          // Only metadata explicitly stamped by the fixture for pages with no server load.
          event.respondWith(keepIfSafe(request, request, (reply) => reply.headers.get("x-pidra-local-page-data") === "1"));
        }
        return;
      }
      // Explicitly no /api, raw mail, snapshot, runtime requests or third-party URL.
      if (!DESTINATIONS.has(request.destination) || !STATIC.test(url.pathname)) return;
      event.respondWith(keepIfSafe(request, request, (reply) => /javascript|text\\/css|font|image|manifest\\+json/.test(reply.headers.get("content-type") ?? "")));
    });
  `, {
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "no-store",
      "service-worker-allowed": "/",
    },
  });
}
