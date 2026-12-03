import type { NoteRow } from "#lib/notes/api.js";
import { jsonInit } from "#lib/http.js";
import type { Intent, NotePatchPayload } from "./intents.js";

export type ProfileNoteIntent = Extract<Intent, { kind: `note.${string}` }>;

export function isProfileNote(intent: Intent): intent is ProfileNoteIntent {
  return intent.kind.startsWith("note.");
}

function noteBody(p: NotePatchPayload): Record<string, unknown> {
  return {
    ...(p.content === undefined ? {} : { content: p.content }),
    ...(p.scope === undefined ? {} : { scope: p.scope }),
    ...("expiresAt" in p ? { expires_at: p.expiresAt ?? null } : {}),
    ...(p.steps === undefined ? {} : { steps: p.steps }),
    ...("appliesTo" in p ? { applies_to: p.appliesTo ?? null } : {}),
    ...("activeFrom" in p ? { active_from: p.activeFrom ?? null } : {}),
  };
}

/** Use only the staged note paths; the persisted UUID is reused after a lost response. */
export function profileNoteRequest(intent: ProfileNoteIntent): [string, RequestInit] {
  if (intent.kind === "note.create") {
    return ["/api/notes", jsonInit("POST", { id: intent.payload.id, ...noteBody(intent.payload) })];
  }
  const { payload: p } = intent;
  const path = "/api/notes/" + encodeURIComponent(p.id);
  if (intent.kind === "note.update") {
    return [path, jsonInit("PATCH", { ...noteBody(intent.payload.patch), base_updated_at: intent.payload.baseUpdatedAt })];
  }
  if (intent.kind === "note.restore") return [path + "/restore", { method: "POST" }];
  return [path, { method: "DELETE" }];
}

/** Optimistic view from this account's drafts. Never writes the legacy mirror. */
export function overlayProfileNotes(notes: NoteRow[], intents: readonly Intent[]): NoteRow[] {
  const rows = new Map(notes.map((row) => [row.id, row]));
  for (const intent of intents) {
    if (!isProfileNote(intent)) continue;
    if (intent.kind === "note.create") {
      const { payload: p } = intent;
      // The server might already have accepted the create before the response was lost. Keep
      // its current row, not the original draft, and then apply any subsequent queued changes.
      if (!rows.has(p.id)) rows.set(p.id, {
        id: p.id, content: p.content, scope: p.scope, created_at: intent.createdAt,
        updated_at: null, expires_at: p.expiresAt, created_by: "user", updated_by: null, deleted_at: null,
        revision_count: 0, steps: p.steps ?? [], applies_to: p.appliesTo ?? null, active_from: p.activeFrom ?? null,
        load_count: 0, last_loaded_on: null,
      });
      continue;
    }
    const row = rows.get(intent.payload.id);
    if (!row) continue;
    const metadata = { updated_at: intent.createdAt, updated_by: "user" };
    if (intent.kind === "note.update") {
      rows.set(row.id, { ...row, ...noteBody(intent.payload.patch), ...metadata });
    } else {
      rows.set(row.id, { ...row, deleted_at: intent.kind === "note.delete" ? intent.createdAt : null, ...metadata });
    }
  }
  return [...rows.values()];
}
