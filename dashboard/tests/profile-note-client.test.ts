import { expect, test } from "bun:test";
import type { Intent } from "../src/lib/offline/intents";
import { overlayProfileNotes, profileNoteRequest } from "../src/lib/offline/profile-notes";

const id = "39b296be-eb05-45b7-83be-afd7795cd5aa";
const createdAt = "2026-12-03T09:00:00.000Z";
const changedAt = "2026-12-03T09:01:00.000Z";
const meta = { attempts: 0, lastError: null };
const create = {
  ...meta, kind: "note.create", id: "create-draft", seq: 1, createdAt,
  payload: {
    id, content: "Offline note", scope: "personal", expiresAt: null,
    steps: ["section2"], appliesTo: { keywords: ["meeting"] }, activeFrom: "2026-12-04",
  },
} satisfies Intent;
const edit = {
  ...meta, kind: "note.update", id: "edit-draft", seq: 2, createdAt: changedAt,
  payload: { id, baseUpdatedAt: null, patch: { content: "Edited offline", expiresAt: "2026-12-12" } },
} satisfies Intent;

test("reopening a queued create sends the same caller UUID and complete payload", () => {
  const [path, init] = profileNoteRequest(JSON.parse(JSON.stringify(create)));
  expect(path).toBe("/api/notes");
  expect(init.method).toBe("POST");
  expect(JSON.parse(String(init.body))).toEqual({
    id, content: "Offline note", scope: "personal", expires_at: null,
    steps: ["section2"], applies_to: { keywords: ["meeting"] }, active_from: "2026-12-04",
  });
  expect(JSON.stringify(init.body)).not.toContain("create-draft");
});

test("a new offline note is immediately editable and keeps its identity and targeting", () => {
  const firstView = overlayProfileNotes([], [create]);
  expect(firstView).toMatchObject([{ id, content: "Offline note", created_at: createdAt, updated_at: null, deleted_at: null }]);
  const editedView = overlayProfileNotes([], [create, edit]);
  expect(editedView).toMatchObject([{
    id, content: "Edited offline", created_at: createdAt, updated_at: changedAt, expires_at: "2026-12-12",
    steps: ["section2"], applies_to: { keywords: ["meeting"] }, active_from: "2026-12-04",
  }]);
  expect(profileNoteRequest(edit)[0]).toBe("/api/notes/" + id);
});

test("a still-queued replay does not overlay its original draft over a newer server row", () => {
  const [row] = overlayProfileNotes([], [create]);
  const server = { ...row, content: "Already saved and changed on the server", updated_at: changedAt, revision_count: 1 };
  expect(overlayProfileNotes([server], [create])).toEqual([server]);
  expect(overlayProfileNotes([server], [create, edit])).toMatchObject([
    { id, content: "Edited offline", revision_count: 1 },
  ]);
});
