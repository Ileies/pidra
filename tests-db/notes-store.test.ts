// src/notes/store.ts against real SQL: the mutable layer's history, soft delete, the Keep seeding
// rules and the trash purge. Each test starts from empty `notes` / `note_revisions`.
import { beforeEach, describe, expect, test } from "bun:test";
import { useTestDatabase } from "./fixtures/database";
import { testLayout } from "../scripts/lib/test-postgres";

const database = await useTestDatabase();
const store = await import("../src/notes/store");
const targeting = await import("../src/notes/targeting");
const user = (await import("../src/db/owner")).ownerUserId();

const USER = { by: "user" } as const;
const CHAT = { by: "chat" } as const;
const MISSING = "00000000-0000-4000-8000-000000000000";

beforeEach(async () => {
  await database.sql`truncate notes cascade`;
});

const revisions = (id: string) => store.noteHistory(user, id);

describe("createNote", () => {
  test("stores the trimmed content with its provenance and no history", async () => {
    const note = await store.createNote(user, { content: "  watch the rates  ", scope: "Intel" }, CHAT);
    expect(note).toMatchObject({ content: "watch the rates", scope: "intel", createdBy: "chat", updatedBy: null, deletedAt: null });
    expect(await revisions(note.id)).toHaveLength(0);
  });

  test("rejects an empty note, an unknown scope and a malformed expiry", async () => {
    await expect(store.createNote(user, { content: "   " }, USER)).rejects.toThrow(/content is required/);
    await expect(store.createNote(user, { content: "x", scope: "secret" }, USER)).rejects.toThrow(/scope must be one of/);
    await expect(store.createNote(user, { content: "x", expiresAt: "next week" }, USER)).rejects.toThrow(/YYYY-MM-DD/);
  });

  // A client-chosen id needs the account-scoped key and forced RLS of the migrated layout; the
  // plain exported schema has neither, so there the store refuses instead of probing across accounts.
  test.skipIf(testLayout() !== "owner-bridge")("replaying a create with the same id returns the first row", async () => {
    const id = crypto.randomUUID();
    const first = await store.createNote(user, { id, content: "original" }, USER);
    const again = await store.createNote(user, { id, content: "different text" }, USER);
    expect(again.id).toBe(first.id);
    expect(again.content).toBe("original");
    expect(await store.listNotes(user, { include: "all" })).toHaveLength(1);
  });

  test.skipIf(testLayout() === "owner-bridge")("a client-chosen id is refused where the account-scoped key is missing", async () => {
    await expect(store.createNote(user, { id: crypto.randomUUID(), content: "x" }, USER)).rejects.toThrow("Account-scoped note IDs unavailable");
  });
});

describe("updateNote", () => {
  test("appends the pre-change state and records who edited, never rewriting the author", async () => {
    const note = await store.createNote(user, { content: "before", scope: "global", expiresAt: "2030-01-01" }, CHAT);
    const edited = await store.updateNote(user,note.id, { content: "after", scope: "personal", expiresAt: null }, USER);

    expect(edited).toMatchObject({ content: "after", scope: "personal", expiresAt: null, createdBy: "chat", updatedBy: "user" });
    expect(edited.updatedAt).not.toBeNull();
    const [revision, ...rest] = await revisions(note.id);
    expect(rest).toHaveLength(0);
    expect(revision).toMatchObject({ operation: "update", previousContent: "before", previousScope: "global", previousExpiresAt: "2030-01-01", changedBy: "user" });
  });

  test("an edit that changes nothing is not a revision", async () => {
    const note = await store.createNote(user, { content: "same", scope: "global" }, USER);
    const result = await store.updateNote(user,note.id, { content: "same", scope: "global" }, CHAT);
    expect(result.updatedAt).toBeNull();
    expect(await revisions(note.id)).toHaveLength(0);
  });

  test("refuses an empty patch, emptied content, a deleted note and an unknown id", async () => {
    const note = await store.createNote(user, { content: "keep" }, USER);
    await expect(store.updateNote(user,note.id, {}, USER)).rejects.toThrow(/nothing to update/);
    await expect(store.updateNote(user,note.id, { content: " " }, USER)).rejects.toThrow(/cannot be emptied/);
    await store.softDeleteNote(user,note.id, USER);
    await expect(store.updateNote(user,note.id, { content: "x" }, USER)).rejects.toThrow(/restore it first/);
    await expect(store.updateNote(user,MISSING, { content: "x" }, USER)).rejects.toMatchObject({ status: 404 });
  });

  test("the history is skipped nowhere: three edits leave three revisions, newest first", async () => {
    const note = await store.createNote(user, { content: "v0" }, USER);
    for (const content of ["v1", "v2", "v3"]) await store.updateNote(user,note.id, { content }, USER);
    expect((await revisions(note.id)).map((r) => r.previousContent)).toEqual(["v2", "v1", "v0"]);
  });
});

describe("soft delete and restore", () => {
  test("a delete only sets deleted_at, hides the note and is undone by restore, each with a revision", async () => {
    const note = await store.createNote(user, { content: "gone soon" }, USER);
    const deleted = await store.softDeleteNote(user,note.id, CHAT);
    expect(deleted.deletedAt).not.toBeNull();
    expect(await store.listNotes(user)).toHaveLength(0);
    expect(await store.listNotes(user, { include: "deleted" })).toHaveLength(1);

    const restored = await store.restoreNote(user,note.id, USER);
    expect(restored.deletedAt).toBeNull();
    expect(restored.content).toBe("gone soon");
    expect((await revisions(note.id)).map((r) => r.operation).sort()).toEqual(["delete", "restore"]);
  });

  test("deleting a deleted note or restoring a live one is a no-op without a revision", async () => {
    const note = await store.createNote(user, { content: "x" }, USER);
    await store.restoreNote(user,note.id, USER);
    expect(await revisions(note.id)).toHaveLength(0);
    await store.softDeleteNote(user,note.id, USER);
    await store.softDeleteNote(user,note.id, USER);
    expect(await revisions(note.id)).toHaveLength(1);
  });
});

describe("revertToRevision", () => {
  test("restores the recorded state and is itself a revision, so the history only grows", async () => {
    const note = await store.createNote(user, { content: "first", scope: "global" }, USER);
    await store.updateNote(user,note.id, { content: "second", scope: "intel" }, USER);
    const [original] = await revisions(note.id);

    const reverted = await store.revertToRevision(user,original.id, CHAT);
    expect(reverted).toMatchObject({ content: "first", scope: "global", updatedBy: "chat" });
    expect(await revisions(note.id)).toHaveLength(2);
  });

  test("reverting a trashed note brings it back", async () => {
    const note = await store.createNote(user, { content: "before" }, USER);
    await store.updateNote(user,note.id, { content: "after" }, USER);
    const [edit] = await revisions(note.id);
    await store.softDeleteNote(user,note.id, USER);

    const reverted = await store.revertToRevision(user,edit.id, USER);
    expect(reverted).toMatchObject({ content: "before", deletedAt: null });
  });

  test("an unknown revision is a 404", async () => {
    await expect(store.revertToRevision(user,MISSING, USER)).rejects.toMatchObject({ status: 404 });
  });
});

describe("listNotes", () => {
  test("filters by scope, text, author and expiry, and sorts", async () => {
    const a = await store.createNote(user, { content: "Alpha rates", scope: "intel", expiresAt: "2030-01-01" }, USER);
    const b = await store.createNote(user, { content: "Beta weather", scope: "personal" }, CHAT);
    const c = await store.createNote(user, { content: "Gamma rates", scope: "intel" }, USER);

    const ids = async (opts: Parameters<typeof store.listNotes>[1]) => (await store.listNotes(user, opts)).map((n) => n.id);
    expect(await ids({ scope: "intel", sort: "oldest" })).toEqual([a.id, c.id]);
    expect(await ids({ query: "RATES", sort: "newest" })).toEqual([c.id, a.id]);
    expect(await ids({ createdBy: "chat" })).toEqual([b.id]);
    expect(await ids({ expiresBefore: "2030-12-31" })).toEqual([a.id]);
    expect(await ids({ expiresBefore: "2029-12-31" })).toEqual([]);

    await store.updateNote(user,a.id, { content: "Alpha rates, revised" }, USER);
    expect((await ids({ sort: "edited" }))[0]).toBe(a.id);
  });

  test("rejects a bad scope, author or date", async () => {
    await expect(store.listNotes(user, { scope: "nope" })).rejects.toThrow(/scope/);
    await expect(store.listNotes(user, { createdBy: "robot" })).rejects.toThrow(/created_by/);
    await expect(store.listNotes(user, { createdSince: "yesterday" })).rejects.toThrow(/created_since/);
  });
});

describe("seedHarvestedNotes", () => {
  test("adds a rule once and ignores empty ones", async () => {
    expect(await store.seedHarvestedNotes(user, [{ key: "k1", content: "Rule one" }, { key: "k2", content: "  " }])).toEqual({ added: 1, refreshed: 0 });
    expect(await store.seedHarvestedNotes(user, [{ key: "k1", content: "Rule one" }])).toEqual({ added: 0, refreshed: 0 });
    const [seeded] = await store.listNotes(user);
    expect(seeded).toMatchObject({ scope: "personal", createdBy: "harvest", sourceKey: "k1" });
  });

  test("a live untouched row follows the new text and keeps the old one as a revision", async () => {
    await store.seedHarvestedNotes(user, [{ key: "k1", content: "Old text" }]);
    expect(await store.seedHarvestedNotes(user, [{ key: "k1", content: "New text" }])).toEqual({ added: 0, refreshed: 1 });
    const [note] = await store.listNotes(user);
    expect(note).toMatchObject({ content: "New text", updatedBy: "harvest" });
    expect((await revisions(note.id)).map((r) => [r.changedBy, r.previousContent])).toEqual([["harvest", "Old text"]]);
  });

  test("a rule the user rewrote or trashed is never overwritten or resurrected", async () => {
    await store.seedHarvestedNotes(user, [{ key: "edited", content: "A" }, { key: "trashed", content: "B" }]);
    const [edited] = await store.listNotes(user, { query: "A" });
    const [trashed] = await store.listNotes(user, { query: "B" });
    await store.updateNote(user,edited.id, { content: "A, mine" }, USER);
    await store.softDeleteNote(user,trashed.id, USER);

    expect(await store.seedHarvestedNotes(user, [{ key: "edited", content: "A from Keep" }, { key: "trashed", content: "B from Keep" }])).toEqual({ added: 0, refreshed: 0 });
    expect((await store.getNote(user,edited.id))?.content).toBe("A, mine");
    expect((await store.getNote(user,trashed.id))?.deletedAt).not.toBeNull();
    expect(await store.listNotes(user, { include: "all" })).toHaveLength(2);
  });
});

describe("pruneDeletedNotes", () => {
  test("purges ordinary notes 30 days after deletion, with their history, and spares Keep rules", async () => {
    const old = await store.createNote(user, { content: "old trash" }, USER);
    const recent = await store.createNote(user, { content: "recent trash" }, USER);
    const live = await store.createNote(user, { content: "alive" }, USER);
    await store.seedHarvestedNotes(user, [{ key: "k1", content: "Keep rule" }]);
    const [rule] = await store.listNotes(user, { query: "Keep rule" });
    for (const id of [old.id, recent.id, rule.id]) await store.softDeleteNote(user,id, USER);
    await database.sql`update notes set deleted_at = now() - interval '31 days' where id in (${old.id}, ${rule.id})`;
    await database.sql`update notes set deleted_at = now() - interval '29 days' where id = ${recent.id}`;

    await store.pruneDeletedNotes(user);

    const left = (await store.listNotes(user, { include: "all" })).map((n) => n.id).sort();
    expect(left).toEqual([live.id, recent.id, rule.id].sort());
    const [{ n }] = await database.sql`select count(*)::int as n from note_revisions where note_id = ${old.id}`;
    expect(n).toBe(0);
  });
});

describe("formatNoteLine", () => {
  test("names scope, expiry, deletion and who wrote and edited it", async () => {
    const note = await store.createNote(user, { content: "line", scope: "contact", expiresAt: "2031-02-03" }, CHAT);
    const edited = await store.updateNote(user,note.id, { content: "line 2" }, USER);
    expect(store.formatNoteLine(edited)).toBe(`${note.id} [contact | expires 2031-02-03 | by chat, edited by user]\nline 2`);
  });
});

describe("targeting", () => {
  const NETCUP = { steps: ["Classify"], appliesTo: { senders: [" netcup ", "netcup", ""], keywords: [] } };

  test("create normalises steps and targets; an all-empty applies_to is stored as untargeted", async () => {
    const note = await store.createNote(user, { content: "pays itself", scope: "personal", activeFrom: "2030-01-01", ...NETCUP }, CHAT);
    expect(note).toMatchObject({ steps: ["classify"], appliesTo: { senders: ["netcup"] }, activeFrom: "2030-01-01" });
    const plain = await store.createNote(user, { content: "plain", appliesTo: { senders: [" "] } }, CHAT);
    expect(plain).toMatchObject({ steps: [], appliesTo: null, activeFrom: null });
  });

  test("rejects an unknown step, an unknown key and a malformed date", async () => {
    await expect(store.createNote(user, { content: "x", steps: ["summarise"] }, USER)).rejects.toThrow(/steps must be one of/);
    await expect(store.createNote(user, { content: "x", appliesTo: { colours: ["red"] } as never }, USER)).rejects.toThrow(/applies_to takes only/);
    await expect(store.createNote(user, { content: "x", activeFrom: "soon" }, USER)).rejects.toThrow(/YYYY-MM-DD/);
  });

  test("update records the previous targeting, and revert restores it", async () => {
    const note = await store.createNote(user, { content: "pays itself", scope: "personal", ...NETCUP }, CHAT);
    const edited = await store.updateNote(user,note.id, { steps: [], appliesTo: null, activeFrom: "2030-02-02" }, USER);
    expect(edited).toMatchObject({ steps: [], appliesTo: null, activeFrom: "2030-02-02" });

    const [revision] = await revisions(note.id);
    expect(revision).toMatchObject({ previousSteps: ["classify"], previousAppliesTo: { senders: ["netcup"] }, previousActiveFrom: null });

    const reverted = await store.revertToRevision(user,revision.id, USER);
    expect(reverted).toMatchObject({ steps: ["classify"], appliesTo: { senders: ["netcup"] }, activeFrom: null });
  });

  test("re-issuing the same targeting is not a revision", async () => {
    const note = await store.createNote(user, { content: "pays itself", scope: "personal", ...NETCUP }, CHAT);
    await store.updateNote(user,note.id, { steps: ["classify"], appliesTo: { senders: ["netcup"] } }, CHAT);
    expect(await revisions(note.id)).toHaveLength(0);
  });

  test("a revision from before targeting existed leaves the current targeting alone on revert", async () => {
    const note = await store.createNote(user, { content: "old", scope: "personal", ...NETCUP }, CHAT);
    await store.updateNote(user,note.id, { content: "new" }, USER);
    const [revision] = await revisions(note.id);
    await database.sql`update note_revisions set previous_steps = null, previous_applies_to = null where id = ${revision.id}`;
    expect(await store.revertToRevision(user,revision.id, USER)).toMatchObject({ content: "old", steps: ["classify"], appliesTo: { senders: ["netcup"] } });
  });

  test("skill parameters become lists, 'none' clears", () => {
    expect(targeting.listFromText(" a, b ,,c")).toEqual(["a", "b", "c"]);
    expect(targeting.listFromText("none")).toEqual([]);
    expect(targeting.targetsFromParams({ content: "x" })).toBeUndefined();
    expect(targeting.targetsFromParams({ senders: "netcup", keywords: "none" })).toEqual({ senders: ["netcup"], keywords: [] });
  });

  test("formatNoteLine shows steps and targets", async () => {
    const note = await store.createNote(user, { content: "line", scope: "personal", ...NETCUP }, CHAT);
    expect(store.formatNoteLine(note)).toBe(`${note.id} [personal | steps: classify | only for senders: netcup | by chat]\nline`);
  });
});
