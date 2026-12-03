// Explicit allowlist and legacy JSON wire shapes for local fixture accounts. Session, profile
// and Origin have already been verified by the local-only hook; never proxy these mutations.
import { z } from "zod";
import type { TenantId } from "$pipeline/db/tenant-id";
import { isUuid } from "$pipeline/util/ids";
import { isLocalDate } from "$pipeline/util/time";
import { NoteError } from "$pipeline/notes/errors";
import type { Actor, Note, NoteWrite } from "$pipeline/notes/store";
import { createTenantNote, editTenantNote, restoreTenantNote, softDeleteTenantNote } from "$pipeline/notes/tenant-mutations";
import { NOTE_BODY_LIMIT, readCappedNoteBody } from "./tenantNoteRequest.js";

const actor: Actor = { by: "user" };
const text = z.string().refine((value) => !value.includes("\0"));
const day = text.refine((value) => {
  const trimmed = value.trim();
  return !trimmed || (!trimmed.startsWith("0000-") && isLocalDate(trimmed));
}).nullable().optional();
const fields = {
  scope: text.optional(),
  expires_at: day,
  steps: z.array(text).optional(),
  applies_to: z.strictObject({
    senders: z.array(text).optional(),
    keywords: z.array(text).optional(),
    entities: z.array(text).optional(),
  }).nullable().optional(),
  active_from: day,
};
const create = z.strictObject({ id: z.string().refine(isUuid).optional(), content: text, ...fields });
const edit = z.strictObject({
  content: text.optional(), ...fields, base_updated_at: z.string().max(64).nullable().optional(),
});

const reply = (data: object, status = 200) => Response.json(data, {
  status, headers: { "cache-control": "private, no-store" },
});
const problem = (status: number, error: string) => reply({ error }, status);
const wireNote = ({ userId: _owner, ...note }: Note) => note;

async function readJson<S extends z.ZodType>(request: Request, schema: S): Promise<z.infer<S> | Response> {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    return problem(415, "json_required");
  }
  if (Number(request.headers.get("content-length")) > NOTE_BODY_LIMIT) return problem(422, "note_too_large");
  try {
    const body = await readCappedNoteBody(request);
    if (body === null) return problem(422, "note_too_large");
    const input = schema.safeParse(JSON.parse(body));
    return input.success ? input.data : problem(400, "invalid_note");
  } catch { return problem(400, "invalid_note"); }
}

function notePatch(input: z.infer<typeof edit>): NoteWrite {
  return {
    content: input.content,
    scope: input.scope,
    steps: input.steps,
    ...(input.expires_at === undefined ? {} : { expiresAt: input.expires_at }),
    ...(input.applies_to === undefined ? {} : { appliesTo: input.applies_to }),
    ...(input.active_from === undefined ? {} : { activeFrom: input.active_from }),
  };
}

export async function fixtureTenantNoteMutation(user: TenantId, request: Request, path: string): Promise<Response> {
  const [id, operation, ...extra] = path.split("/");
  try {
    if (path === "" && request.method === "POST") {
      const input = await readJson(request, create);
      if (input instanceof Response) return input;
      return reply(wireNote(await createTenantNote(user, { ...notePatch(input), content: input.content, id: input.id }, actor)), 201);
    }
    if (!isUuid(id) || extra.length) return problem(404, "note_not_found");
    if (operation === "restore" && request.method === "POST") {
      return reply(wireNote((await restoreTenantNote(user, id, actor)).note));
    }
    if (operation !== undefined) return problem(404, "note_not_found");
    if (request.method === "DELETE") return reply(wireNote((await softDeleteTenantNote(user, id, actor)).note));
    if (request.method === "PATCH") {
      const input = await readJson(request, edit);
      if (input instanceof Response) return input;
      const { note, conflict } = await editTenantNote(user, id, notePatch(input), actor, input.base_updated_at);
      return reply({ ...wireNote(note), _conflict: conflict });
    }
    return problem(405, "method_not_allowed");
  } catch (error) {
    if (error instanceof NoteError) return error.status === 404 ? problem(404, "note_not_found") : problem(400, "invalid_note");
    return problem(503, "note_unavailable");
  }
}
