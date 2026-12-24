// src/notes/select.ts against real SQL: which scopes each step reads, and that deleted and expired
// notes never come back. Each test starts from empty `notes`.
import { beforeEach, describe, expect, test } from "bun:test";
import { useTestDatabase } from "./fixtures/database";

const database = await useTestDatabase();
const store = await import("../src/notes/store");
const { selectNotes, selectNotesForItems, MAX_ITEM_NOTES, PROPOSAL_PREFIX } =await import("../src/notes/select");
const user = (await import("../src/db/owner")).ownerUserId();

const USER = { by: "user" } as const;
const TODAY = "2030-06-15";

beforeEach(async () => {
  await database.sql`truncate notes cascade`;
});

const contents = async (step: Parameters<typeof selectNotes>[1]) => (await selectNotes(user, step, TODAY)).map((n) => n.content);

describe("selectNotes", () => {
  test("each step reads only its scopes", async () => {
    for (const scope of ["global", "intel", "personal", "contact", "search"]) {
      await store.createNote(user,{ content: scope, scope }, USER);
    }

    expect((await contents("classify")).sort()).toEqual(["contact", "global", "personal"]);
    expect((await contents("section1")).sort()).toEqual(["global", "intel"]);
    expect((await contents("section2")).sort()).toEqual(["global", "personal"]);
    expect(await contents("news")).toEqual(["intel"]);
    expect(await contents("actions")).toEqual(["personal"]);
    expect((await contents("reconcile")).sort()).toEqual(["contact", "personal"]);
    expect(await contents("search")).toEqual(["search"]);
  });

  test("skips deleted notes and notes expired before the run date, keeps one expiring that day", async () => {
    const gone = await store.createNote(user,{ content: "deleted", scope: "personal" }, USER);
    await store.softDeleteNote(user, gone.id, USER);
    await store.createNote(user,{ content: "expired", scope: "personal", expiresAt: "2030-06-14" }, USER);
    await store.createNote(user,{ content: "last day", scope: "personal", expiresAt: TODAY }, USER);
    await store.createNote(user,{ content: "open ended", scope: "personal" }, USER);

    for (const step of ["classify", "section2", "actions", "reconcile"] as const) {
      expect((await contents(step)).sort()).toEqual(["last day", "open ended"]);
    }
  });

  test("a note is live from active_from and not before", async () => {
    await database.sql`insert into notes (content, scope, active_from) values ('later', 'personal', '2030-06-16'), ('today', 'personal', ${TODAY}), ('earlier', 'personal', '2030-01-01')`;
    expect((await contents("section2")).sort()).toEqual(["earlier", "today"]);
  });

  test("steps limit a note to the named steps; empty means every step its scope reaches", async () => {
    await database.sql`insert into notes (content, scope, steps) values ('only classify', 'personal', '{classify}'), ('everywhere', 'personal', '{}')`;
    expect((await contents("classify")).sort()).toEqual(["everywhere", "only classify"]);
    expect(await contents("section2")).toEqual(["everywhere"]);
    expect(await contents("actions")).toEqual(["everywhere"]);
  });

  test("applies_to loads a note only for a matching item, and never for a stage without one", async () => {
    await database.sql`insert into notes (content, scope, applies_to) values
      ('netcup pays itself', 'personal', '{"senders": ["netcup"]}'),
      ('invoice from netcup', 'personal', '{"senders": ["netcup"], "keywords": ["invoice"]}'),
      ('plain', 'personal', null)`;
    const names = async (item?: Parameters<typeof selectNotes>[3]) =>
      (await selectNotes(user, "classify", TODAY, item)).map((n) => n.content).sort();

    expect(await names()).toEqual(["plain"]);
    expect(await names({ sender: "billing@Netcup.de", text: "Your Invoice" })).toEqual(["invoice from netcup", "netcup pays itself", "plain"]);
    expect(await names({ sender: "billing@netcup.de", text: "Welcome" })).toEqual(["netcup pays itself", "plain"]);
    expect(await names({ sender: "other@example.com", text: "invoice" })).toEqual(["plain"]);
    expect(await names({ sender: null, text: "netcup invoice" })).toEqual(["plain"]);
  });

  test("mailboxes match the mailbox a mail arrived in, and never an item that is not mail", async () => {
    await database.sql`insert into notes (content, scope, applies_to) values ('the club runs it', 'personal', '{"mailboxes": ["me@club.example.com", "me@tv.example.com"]}')`;
    const count = async (item: Parameters<typeof selectNotes>[3]) => (await selectNotes(user, "classify", TODAY, item)).length;
    expect(await count({ sender: "new@example.com", text: "hi", mailbox: "Me@Club.example.com" })).toBe(1);
    expect(await count({ sender: "new@example.com", text: "hi", mailbox: "me@tv.example.com" })).toBe(1);
    expect(await count({ sender: "me@club.example.com", text: "me@club.example.com", mailbox: "private@example.com" })).toBe(0);
    expect(await count({ text: "me@club.example.com" })).toBe(0);
  });

  test("entities match the item text or its entity names", async () => {
    await database.sql`insert into notes (content, scope, applies_to) values ('about acme', 'personal', '{"entities": ["Acme"]}')`;
    expect(await selectNotes(user, "classify", TODAY, { text: "unrelated", entities: ["Acme Corp"] })).toHaveLength(1);
    expect(await selectNotes(user, "classify", TODAY, { text: "news from ACME today" })).toHaveLength(1);
    expect(await selectNotes(user, "classify", TODAY, { text: "nothing" })).toHaveLength(0);
  });

  test("selectNotesForItems adds a targeted note only when one of the items matches, and records its load", async () => {
    await database.sql`insert into notes (content, scope, applies_to) values
      ('always', 'intel', null),
      ('about acme', 'intel', '{"entities": ["Acme"]}'),
      ('about globex', 'intel', '{"entities": ["Globex"]}')`;
    const pick = async (items: Parameters<typeof selectNotesForItems>[3]) =>
      (await selectNotesForItems(user, "section1", TODAY, items)).map((n) => n.content).sort();

    expect(await pick([])).toEqual(["always"]);
    expect(await pick([{ sender: "a", text: "x", entities: ["Acme Corp"] }])).toEqual(["about acme", "always"]);
    expect(await pick([{ text: "Globex ships" }, { text: "Acme ships" }])).toEqual(["about acme", "about globex", "always"]);

    const loaded = await database.sql`select n.content from note_loads l join notes n on n.id = l.note_id where l.step = 'section1' order by n.content`;
    expect(loaded.map((r: { content: string }) => r.content)).toEqual(["about acme", "about globex", "always"]);
  });

  test("selectNotesForItems caps targeted notes, oldest first", async () => {
    for (let i = 0; i < MAX_ITEM_NOTES + 3; i++) {
      await store.createNote(user,{ content: `acme ${i}`, scope: "intel", appliesTo: { entities: ["Acme"] } }, USER);
    }
    const picked = await selectNotesForItems(user, "section1", TODAY, [{ text: "Acme" }]);
    expect(picked).toHaveLength(MAX_ITEM_NOTES);
    expect(picked[0]!.content).toBe("acme 0");
  });

  test("returns oldest first", async () => {
    await store.createNote(user,{ content: "first", scope: "intel" }, USER);
    await store.createNote(user,{ content: "second", scope: "intel" }, USER);
    expect(await contents("news")).toEqual(["first", "second"]);
  });
});

describe("weekly meta-run proposals", () => {
  test("no step loads a prompt-diff proposal, even a global one", async () => {
    await store.createNote(user,{ content: `${PROPOSAL_PREFIX} (2030-06-10):\n\nchange x`, scope: "global" }, { by: "system" });
    await store.createNote(user,{ content: "a rule", scope: "global" }, USER);
    for (const step of ["classify", "section1", "section2"] as const) expect(await contents(step)).toEqual(["a rule"]);
  });
});
