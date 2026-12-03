// Notes entered on one device survive retransmission but never cross account ownership.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";
import { requireTenantId, type TenantId } from "../src/db/tenant-id";
import { createTenantAppRole } from "./fixtures/tenant-app-role";

const rawUrl = process.env.PIDRA_TEST_DATABASE_URL;
if (!rawUrl) throw new Error("Run with bun run test:db");
const database = await createLegacyDatabase(rawUrl);
afterAll(database.close);
const a = requireTenantId(crypto.randomUUID());
const b = requireTenantId(crypto.randomUUID());
const oldNoteId = crypto.randomUUID();
const oldRevisionId = crypto.randomUUID();
const oldSkillId = crypto.randomUUID();
const oldConversationId = crypto.randomUUID();
const owner = { id: a, email: "alpha@example.test" };
const day = "2026-10-05";
const migrations = await readMigrations();
const sessionRoles = await makeFixtureSessionRoles(database.sql);
const migrationOptions = { owner, enforce: true, sessionRoles };

// Seed pre-tenancy values and relational provenance, not rows synthesized by the new store.
await database.sql.begin(async (tx) => {
  await tx`INSERT INTO notes(id,content,scope,source_key,deleted_at)
    VALUES (${oldNoteId},'old note','personal','fixture-tombstone',now())`;
  await tx`INSERT INTO note_loads(note_id,step,run_date) VALUES (${oldNoteId},'section2',${day})`;
  await tx`INSERT INTO skill_executions(id,skill_name) VALUES (${oldSkillId},'fixture-skill')`;
  await tx`INSERT INTO chat_conversations(id,title) VALUES (${oldConversationId},'fixture conversation')`;
  await tx`INSERT INTO note_revisions(id,note_id,operation,changed_by,previous_content,previous_scope,skill_execution_id,conversation_id)
    VALUES (${oldRevisionId},${oldNoteId},'delete','chat','earlier note','personal',${oldSkillId},${oldConversationId})`;
});
await runMigrations(database.sql, migrations, { through: 1 });
await database.sql`INSERT INTO users (id,email,email_verified_at,role,status)
  VALUES (${a},${owner.email},now(),'admin','active')`;
await runMigrations(database.sql, migrations, { through: 11, ...migrationOptions });
await database.sql`INSERT INTO users (id,email) VALUES (${b},'beta@example.test')`;
const { url } = await createTenantAppRole(database, {
  notes: ["SELECT", "INSERT", "UPDATE"],
  note_revisions: ["SELECT", "INSERT"],
  note_loads: ["SELECT", "INSERT"],
});
process.env.DATABASE_URL = url;

const notes = await import("../src/notes/tenant-mutations");
const { withPipelineUser } = await import("../src/db/tenant");
const { recordTenantLoads } = await import("../src/notes/loads");
const device = { by: "user" as const };
const ownNotes = (user: TenantId, id: string) => withPipelineUser(user, (tx) =>
  tx.execute(sql`SELECT id,user_id,content FROM notes WHERE id=${id}`));
const ownRevisions = (user: TenantId, id: string) => withPipelineUser(user, (tx) =>
  tx.execute(sql`SELECT id,user_id,operation,previous_content,skill_execution_id,conversation_id
    FROM note_revisions WHERE note_id=${id} ORDER BY previous_content`));
const ownLoads = (user: TenantId, id: string) => withPipelineUser(user, (tx) =>
  tx.execute(sql`SELECT user_id,note_id,step,run_date::text AS run_date FROM note_loads WHERE note_id=${id} ORDER BY step`));

async function oldSnapshot() {
  const [snapshot] = await database.sql`SELECT
    (SELECT to_jsonb(n) FROM notes n WHERE n.user_id=${a} AND n.id=${oldNoteId}) AS note,
    (SELECT to_jsonb(l) FROM note_loads l WHERE l.user_id=${a} AND l.note_id=${oldNoteId}) AS load,
    (SELECT to_jsonb(r) FROM note_revisions r WHERE r.user_id=${a} AND r.id=${oldRevisionId}) AS revision`;
  return snapshot;
}

test("before the rekey, every client UUID is blocked uniformly while generated IDs still work", async () => {
  const unused = crypto.randomUUID();
  const input = { content: " synthetic note ", scope: "personal" };
  for (const id of [unused, oldNoteId]) {
    const error = await notes.createTenantNote(b, { ...input, id }, device).then(() => null, (err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Account-scoped note IDs unavailable");
  }
  expect(await ownNotes(b, unused)).toHaveLength(0);
  expect(await ownNotes(b, oldNoteId)).toHaveLength(0);
  const generated = await notes.createTenantNote(b, input, device);
  expect(generated.id).toMatch(/^[a-f0-9-]{36}$/);
  expect(generated.userId).toBe(b);
  expect(generated.content).toBe("synthetic note");
});

describe("after the account note ID rekey", () => {
  beforeAll(async () => {
    const before = await oldSnapshot();
    expect(before.note).toMatchObject({ id: oldNoteId, user_id: a, content: "old note" });
    expect(before.load).toMatchObject({ note_id: oldNoteId, user_id: a, run_date: day, step: "section2" });
    expect(before.revision).toMatchObject({
      id: oldRevisionId, user_id: a, note_id: oldNoteId, previous_content: "earlier note",
      skill_execution_id: oldSkillId, conversation_id: oldConversationId,
    });
    expect(await runMigrations(database.sql, migrations, { through: 12, ...migrationOptions }))
      .toEqual(["0012_account_note_ids.sql"]);
    expect(await oldSnapshot()).toEqual(before);
  });

  test("a foreign existing UUID does not let the other account change a note or attach history to it", async () => {
    await expect(notes.editTenantNote(b, oldNoteId, { content: "wrong owner" }, device)).rejects.toThrow("note not found");
    await expect(notes.softDeleteTenantNote(b, oldNoteId, device)).rejects.toThrow("note not found");
    await expect(notes.restoreTenantNote(b, oldNoteId, device)).rejects.toThrow("note not found");
    await expect(withPipelineUser(b, (tx) => tx.execute(sql`INSERT INTO note_loads (user_id,note_id,step,run_date)
      VALUES (${b},${oldNoteId},'section2',${day})`))).rejects.toMatchObject({ cause: { errno: "23503" } });
    await expect(withPipelineUser(b, (tx) => tx.execute(sql`INSERT INTO note_revisions (user_id,note_id,operation,changed_by)
      VALUES (${b},${oldNoteId},'update','user')`))).rejects.toMatchObject({ cause: { errno: "23503" } });

    // Reusing that UUID by design produces B's own note; old links and history still belong solely to A.
    const reuse = await notes.createTenantNote(b, { id: oldNoteId, content: "Beta reused UUID", scope: "personal" }, device);
    expect(reuse.id).toBe(oldNoteId);
    expect(await ownNotes(a, oldNoteId)).toEqual([{ id: oldNoteId, user_id: a, content: "old note" }]);
    expect(await ownNotes(b, oldNoteId)).toEqual([{ id: oldNoteId, user_id: b, content: "Beta reused UUID" }]);
    expect(await ownLoads(b, oldNoteId)).toHaveLength(0);
    expect(await ownRevisions(b, oldNoteId)).toHaveLength(0);
    expect(await ownLoads(a, oldNoteId)).toEqual([{ user_id: a, note_id: oldNoteId, step: "section2", run_date: day }]);
    expect(await ownRevisions(a, oldNoteId)).toEqual([{
      id: oldRevisionId, user_id: a, operation: "delete", previous_content: "earlier note",
      skill_execution_id: oldSkillId, conversation_id: oldConversationId,
    }]);
  });

  test("concurrent same-account POSTs return the first note, never overwrite current edits, and keep per-account history", async () => {
    const id = crypto.randomUUID();
    const [one, duplicate, other] = await Promise.all([
      notes.createTenantNote(a, { id, scope: "personal", content: " Alpha one " }, device),
      notes.createTenantNote(a, { id, scope: "personal", content: " Alpha two " }, device),
      notes.createTenantNote(b, { id, scope: "personal", content: " Beta " }, device),
    ]);
    // Either concurrent A submission may commit first; the other must return that exact row.
    expect(one.id).toBe(id);
    expect(["Alpha one", "Alpha two"]).toContain(one.content);
    expect(one.userId).toBe(a);
    expect(duplicate).toEqual(one);
    expect(other).toMatchObject({ id, userId: b, content: "Beta" });

    const edited = await notes.editTenantNote(a, id, { content: "Alpha edited" }, device);
    expect(edited.note.content).toBe("Alpha edited");
    const repeat = await Promise.all([
      notes.createTenantNote(a, { id, scope: "global", content: "never replaces current" }, device),
      notes.createTenantNote(a, { id, scope: "personal", content: "late retry" }, device),
    ]);
    expect(repeat).toEqual([edited.note, edited.note]);
    expect(await ownNotes(a, id)).toEqual([{ id, user_id: a, content: "Alpha edited" }]);
    expect(await ownNotes(b, id)).toEqual([{ id, user_id: b, content: "Beta" }]);
    await notes.editTenantNote(b, id, { content: "Beta edited" }, device);

    await Promise.all([
      recordTenantLoads(a, "section2", day, [{ id }]),
      recordTenantLoads(b, "section2", day, [{ id }]),
    ]);
    await recordTenantLoads(a, "section2", day, [{ id }]);
    for (const [user, previous] of [[a, one.content], [b, "Beta"]] as const) {
      expect(await ownRevisions(user, id)).toEqual([{
        id: expect.any(String), user_id: user, operation: "update", previous_content: previous,
        skill_execution_id: null, conversation_id: null,
      }]);
      expect(await ownLoads(user, id)).toEqual([{ user_id: user, note_id: id, step: "section2", run_date: day }]);
    }
  });

  test("offline edits compare stamps under the owner row lock and append correct revisions", async () => {
    const id = crypto.randomUUID();
    await notes.createTenantNote(a, { id, scope: "personal", content: "synthetic note" }, device);
    const changed = await notes.editTenantNote(a, id, { content: "edited once" }, device, null);
    expect(changed.conflict).toBe(false);
    const late = await notes.editTenantNote(a, id, { content: "late edit" }, device, null);
    expect(late.conflict).toBe(true);
    await notes.softDeleteTenantNote(a, id, device);
    await expect(notes.editTenantNote(a, id, { content: "while deleted" }, device)).rejects.toThrow("restore it first");
    const restored = await notes.restoreTenantNote(a, id, device);
    expect(restored.note.content).toBe("late edit");
    expect(restored.note.deletedAt).toBeNull();
    const revisions = await ownRevisions(a, id);
    expect(revisions).toHaveLength(4);
    expect(revisions.every((r) => r.user_id === a)).toBe(true);
    expect(revisions.find((r) => r.previous_content === "synthetic note")?.operation).toBe("update");
    expect(await ownRevisions(b, id)).toHaveLength(0);
  });
});
