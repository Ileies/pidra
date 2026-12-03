import type { RequestHandler } from "./$types";
import { startRun, getStatus } from "#lib/server/contextBuilder.js";
import { requestUser } from "#lib/server/requestUser.js";

// Called by `useContextRun` (lib/contextBuilder). Body `{ mode?: "full" | "update" }`; anything
// else means "let the builder pick". 409 while a run is already in progress.
export const POST: RequestHandler = async ({ request, locals }) => {
  const user = requestUser(locals);
  const status = await getStatus(user);
  if (status.running) {
    return Response.json({ ok: false, error: "A run is already in progress." }, { status: 409 });
  }

  const body = await request.json().catch(() => ({}));
  const mode = body?.mode === "full" || body?.mode === "update" ? body.mode : null;

  const result = startRun(user, mode);
  if (!result.ok) return Response.json(result, { status: 409 });
  return Response.json(result);
};
