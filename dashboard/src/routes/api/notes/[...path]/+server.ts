import { dev } from "$app/env";
import type { RequestHandler } from "./$types";
import { bridgeProxy } from "#lib/server/bridge.js";
import { requestUser } from "#lib/server/requestUser.js";

// Note writes live on the skills bridge, because `src/notes/store.ts` there is the only writer of
// `notes` and `note_revisions` - the same store the note skills use. The dashboard only proxies,
// so a UI edit and a chat edit cannot drift apart or skip the revision trail.

/** A note or revision id is one segment other than `.` and `..`, which a URL parser would resolve to another path. */
const ID = "(?!\\.{1,2}(?:/|$))[^/]+";
const route = (tail: string) => new RegExp(`^${tail}$`);

/** The note routes the bridge serves (`src/server/routes/notes.ts`): anything else is a 404 here, never forwarded. */
const FORWARDED: Record<string, RegExp[]> = {
  GET: [route(""), route(`/${ID}/history`)],
  POST: [route(""), route(`/${ID}/restore`), route(`/revisions/${ID}/revert`)],
  PATCH: [route(`/${ID}`)],
  DELETE: [route(`/${ID}`)],
};

const handler: RequestHandler = async ({ request, params, url, locals }) => {
  if (dev && process.env.PIDRA_TENANT_LOCAL_FIXTURE === "1") {
    // In fixture mode an unverified or unsupported request must never talk to the old bridge.
    if (!locals.fixtureTenantSession) return Response.json({ error: "local_fixture_unavailable" }, {
      status: 503, headers: { "cache-control": "private, no-store" },
    });
    const { fixtureTenantNoteMutation } = await import("#lib/server/offline/fixtureTenantNotes.js");
    return fixtureTenantNoteMutation(locals.fixtureTenantSession.user, request, params.path ?? "");
  }

  const tail = params.path ? `/${params.path}` : "";
  if (!FORWARDED[request.method]?.some((allowed) => allowed.test(tail))) return Response.json({ error: "Not found" }, { status: 404 });

  const body = request.method === "GET" || request.method === "DELETE" ? null : (await request.text()) || null;
  return bridgeProxy(requestUser(locals), `/api/notes${tail}${url.search}`, {
    method: request.method,
    headers: body === null ? undefined : { "Content-Type": "application/json" },
    body,
  });
};

export const GET = handler;
export const POST = handler;
export const PATCH = handler;
export const DELETE = handler;
