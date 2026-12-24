// Local note-replay endpoint contract. No legacy endpoint fallback and no trust in the supplied profile header.
import { z } from "zod";
import { resolveTenantSession, SessionValidationUnavailable } from "#lib/server/session-resolution.js";
import { PROFILE_HEADER, profileMatchesVerifiedUser } from "#lib/offline/profile-transport.js";
import type { TenantId } from "$pipeline/db/tenant-id";

const id = z.uuid();
const expiry = z.string().nullable();
const targets = z.object({
  senders: z.array(z.string()).optional(), keywords: z.array(z.string()).optional(), entities: z.array(z.string()).optional(),
  mailboxes: z.array(z.string()).optional(),
}).strict().nullable().optional();
const targeting = {
  steps: z.array(z.string()).optional(), appliesTo: targets, activeFrom: expiry.optional(),
};
const noteIntent = z.discriminatedUnion("kind", [
  z.object({ kind:z.literal("note.create"), payload:z.object({
    id, content:z.string(), scope:z.string(), expiresAt:expiry, ...targeting,
  }).strict() }),
  z.object({ kind:z.literal("note.update"), payload:z.object({
    id, baseUpdatedAt:expiry, patch:z.object({
      content:z.string().optional(), scope:z.string().optional(), expiresAt:expiry.optional(), ...targeting,
    }).strict(),
  }).strict() }),
  z.object({ kind:z.literal("note.delete"), payload:z.object({ id }).strict() }),
  z.object({ kind:z.literal("note.restore"), payload:z.object({ id }).strict() }),
]);
export type TenantNoteIntent = z.infer<typeof noteIntent>;
export type TenantNoteDispatch = (user: TenantId, intent: TenantNoteIntent) => Promise<{ conflict?: boolean }>;

const HEADERS = { "cache-control": "private, no-store", "x-pidra": "1" };
export const NOTE_BODY_LIMIT = 128 * 1024;

export async function readCappedNoteBody(request: Request): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decode = new TextDecoder("utf-8", { fatal:true });
  let length = 0;
  let text = "";
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return text + decode.decode();
      length += part.value.byteLength;
      if (length > NOTE_BODY_LIMIT) { void reader.cancel().catch(() => {}); return null; }
      text += decode.decode(part.value, { stream:true });
    }
  } finally { reader.releaseLock(); }
}

/** The origin must be a server-configured canonical origin, not reconstructed from an untrusted header. */
export async function tenantNoteRequest(
  request: Request, rawCookie: string | undefined, trustedOrigin: string, dispatch: TenantNoteDispatch,
): Promise<Response> {
  const err = (status: number, tag: string) => Response.json({ error:tag }, { status, headers:HEADERS });
  if (request.method !== "POST") return err(405,"method_not_allowed");
  if (request.headers.get("origin") !== trustedOrigin) return err(403,"origin_not_allowed");
  if (request.headers.get("content-type")?.split(";",1)[0].trim().toLowerCase() !== "application/json") {
    return err(415,"json_required");
  }

  let session;
  try { session = await resolveTenantSession(rawCookie); }
  catch (error) {
    if (!(error instanceof SessionValidationUnavailable)) throw error;
    return err(503,"session_unavailable");
  }
  if (!session) return err(401,"unauthorized");
  if (!profileMatchesVerifiedUser(request.headers,session.user)) return err(409,"profile_changed");
  const headers = { ...HEADERS, [PROFILE_HEADER]: session.user };
  const problem = (status:number,error:string) => Response.json({error},{status,headers});
  if (Number(request.headers.get("content-length")) > NOTE_BODY_LIMIT) return problem(422,"note_too_large");

  let input;
  try {
    const body = await readCappedNoteBody(request);
    if (body === null) return problem(422,"note_too_large");
    input = noteIntent.safeParse(JSON.parse(body));
  } catch { return problem(400,"invalid_intent"); }
  if (!input.success) return problem(400,"invalid_intent");
  try {
    return Response.json(await dispatch(session.user,input.data),{headers});
  } catch (error) {
    const status = (error as {status?: unknown})?.status;
    if (status === 404) return problem(404,"note_not_found");
    if (status === 400) return problem(400,"invalid_note");
    return problem(503,"note_unavailable");
  }
}
