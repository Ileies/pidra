// Account isolation of the converted stores (notes, questions, quick actions, corrections, lookup,
// contacts): with two accounts in one database, B can neither read nor change A's rows through them.
import { describe, expect, mock, test } from "bun:test";
import { addAccount, asSuperuser, BRIDGE_OWNER_ID, useTestDatabase } from "./fixtures/database";

mock.module("../src/skills/execute", () => ({ executeSkill: async () => ({ status: "executed", message: "ok" }) }));
mock.module("../src/ingest/google", () => ({ calendarTimeZone: async () => "UTC", listCalendarEvents: async () => [] }));
mock.module("../src/ai/active-prompts", () => ({ activePrompt: async () => ({ text: "classify", version: 1 }) }));
mock.module("../src/ai/openai", () => ({
  extractJson: async () => ({}),
  usageTally: () => ({ tokensIn: 0, tokensOut: 0, onUsage() {} }),
}));

const database = await useTestDatabase();
const { requireTenantId } = await import("../src/db/tenant-id");
const a = requireTenantId(BRIDGE_OWNER_ID);
const b = requireTenantId(crypto.randomUUID());
await addAccount(database, b, "beta-scope@example.test");

const notes = await import("../src/notes/store");
const loads = await import("../src/notes/loads");
const select = await import("../src/notes/select");
const questions = await import("../src/questions/store");
const { applyPlan } = await import("../src/questions/apply-plan");
const actions = await import("../src/actions/store");
const corrections = await import("../src/context/corrections");
const lookup = await import("../src/context/lookup");

const device = { by: "user" } as const;

describe("notes", () => {
  test("B cannot list, read, edit, delete, restore, revert or purge A's notes, and A's loads stay A's", async () => {
    const note = await notes.createNote(a, { content: "alpha only", scope: "personal" }, device);
    await notes.updateNote(a, note.id, { content: "alpha edited" }, device);
    const [revision] = await notes.noteHistory(a, note.id);
    await loads.recordLoads(a, "section2", "2030-06-15", [note]);

    expect(await notes.listNotes(b, { include: "all" })).toEqual([]);
    expect(await notes.getNote(b, note.id)).toBeNull();
    expect(await notes.noteHistory(b, note.id)).toEqual([]);
    await expect(notes.updateNote(b, note.id, { content: "hijack" }, device)).rejects.toMatchObject({ status: 404 });
    await expect(notes.softDeleteNote(b, note.id, device)).rejects.toMatchObject({ status: 404 });
    await expect(notes.restoreNote(b, note.id, device)).rejects.toMatchObject({ status: 404 });
    await expect(notes.revertToRevision(b, revision!.id, device)).rejects.toMatchObject({ status: 404 });
    expect((await loads.loadStatsFor(b, [note.id])).size).toBe(0);
    expect((await loads.loadStatsFor(a, [note.id])).get(note.id)?.count).toBe(1);
    expect(await select.selectNotes(b, "section2", "2030-06-15")).toEqual([]);
    expect((await select.selectNotes(a, "section2", "2030-06-15")).map((n) => n.content)).toEqual(["alpha edited"]);
    expect((await notes.getNote(a, note.id))?.content).toBe("alpha edited");

    await notes.softDeleteNote(a, note.id, device);
    await database.sql`UPDATE notes SET deleted_at = now() - interval '40 days' WHERE id = ${note.id}`;
    await notes.pruneDeletedNotes(b);
    expect(await notes.getNote(a, note.id)).not.toBeNull();
    await notes.pruneDeletedNotes(a);
    expect(await notes.getNote(a, note.id)).toBeNull();
  });

  test("a harvested rule key seeds each account separately", async () => {
    await notes.seedHarvestedNotes(a, [{ key: "scope_rule", content: "Rule for A" }]);
    expect(await notes.listNotes(b, { include: "all" })).toEqual([]);
    expect(await notes.seedHarvestedNotes(b, [{ key: "scope_rule", content: "Rule for B" }])).toEqual({ added: 1, refreshed: 0 });
    expect((await notes.listNotes(a, { query: "Rule" })).map((n) => n.content)).toEqual(["Rule for A"]);
    expect((await notes.listNotes(b, { query: "Rule" })).map((n) => n.content)).toEqual(["Rule for B"]);
  });
});

describe("questions", () => {
  test("B cannot see, answer, dismiss or reopen A's question, and a plan only touches its own queue", async () => {
    const { question } = await questions.createChatQuestion(a, "Is the office open?", "why", null);
    expect(await questions.listOpen(b)).toEqual([]);
    expect(await questions.listQuestions(b, { status: "all" })).toEqual([]);
    await expect(questions.answerQuestion(b, question.id, "yes")).rejects.toMatchObject({ kind: "not_found" });
    await expect(questions.dismissQuestion(b, question.id)).rejects.toMatchObject({ kind: "not_found" });
    await expect(questions.reopenQuestion(b, question.id)).rejects.toMatchObject({ kind: "not_found" });
    await expect(questions.getAnsweredQuestion(b, question.id)).rejects.toMatchObject({ kind: "not_found" });
    expect(await questions.askedFrom(b, question.id)).toEqual({ reason: null, conversationId: null });
    expect((await questions.askedFrom(a, question.id)).reason).toBe("why");
    await questions.setAnswerOutcome(b, question.id, "done", "forged");
    expect((await questions.listOpen(a))[0]!.answerOutcome).toBeNull();

    const empty = { rewrites: [], resolves: [], merges: [], attaches: [], created: [], dropped: [] };
    const touched = await applyPlan(b, { ...empty, resolves: [{ id: question.id, reason: "not yours" }] }, "2030-06-15");
    expect(touched).toEqual([]);
    expect((await questions.listOpen(a)).map((q) => q.id)).toEqual([question.id]);
    const created = await applyPlan(b, { ...empty, created: [{ kind: "chat", question: "B's own?", candidates: [] }] }, "2030-06-15");
    expect(created).toHaveLength(1);
    expect((await questions.listOpen(a)).map((q) => q.question)).toEqual(["Is the office open?"]);
    expect((await questions.listOpen(b)).map((q) => q.question)).toEqual(["B's own?"]);

    await questions.answerQuestion(a, question.id, "yes, until six");
    expect(await questions.listRecentlyAnswered(b, 7)).toEqual([]);
    expect((await questions.listRecentlyAnswered(a, 7)).map((q) => q.answer)).toEqual(["yes, until six"]);
  });
});

describe("quick actions", () => {
  test("B's proposals, taps and dismissals never reach A's actions", async () => {
    const proposal = {
      kind: "add_todo" as const, skillName: "add_todo_item", parameters: { title: "Call the bank" },
      preview: { kind: "add_todo" as const, title: "Call the bank", due: null, notes: null },
      reason: "mail", sourceExtractionIds: [], discarded: null,
    };
    await actions.saveProposals(a, "2030-06-15", [proposal]);
    const [row] = await database.sql`SELECT id FROM report_actions WHERE user_id = ${a}`;
    await actions.saveProposals(b, "2030-06-15", []);
    expect(await database.sql`SELECT id FROM report_actions WHERE user_id = ${a}`).toHaveLength(1);
    await expect(actions.runAction(b, row.id)).rejects.toMatchObject({ kind: "not_found" });
    await expect(actions.dismissAction(b, row.id)).rejects.toMatchObject({ kind: "not_found" });
    expect((await database.sql`SELECT status FROM report_actions WHERE id = ${row.id}`)[0]!.status).toBe("proposed");
    expect((await actions.dismissAction(a, row.id)).status).toBe("dismissed");
  });
});

describe("contacts, corrections and lookup", () => {
  test("mail and mailbox look-ups stay inside the account", async () => {
    const mail = await import("../src/context/mail");
    const [row] = await database.sql`INSERT INTO raw_items (user_id,run_date,source_type,source_name,account_id,raw_content)
      VALUES (${a},'2030-06-15','personal_email','ruth@club.example.com','alpha@club.example.com',${"Subject: Studio\nFrom: r\n\nSaturday at nine"}) RETURNING id`;
    await database.sql`INSERT INTO email_accounts (user_id,account_user,label,kind,host,password,custom_instructions) VALUES (${a},'alpha@club.example.com','Club','work','imap.example.com','synthetic','Club mail')`;

    expect(await mail.searchMail(a, { mailbox: "club.example.com" }, 5)).toMatchObject([{ id: row.id, subject: "Studio", body: "Saturday at nine" }]);
    expect(await mail.searchMail(b, { mailbox: "club.example.com" }, 5)).toEqual([]);
    expect(await mail.getMail(b, row.id)).toBeNull();
    expect(await mail.mailSenders(b, { sender: "ruth" }, 5)).toEqual([]);
    expect((await lookup.searchContext(a, "club", "mailbox")).map((h) => h.key)).toEqual(["alpha@club.example.com"]);
    expect(await lookup.searchContext(b, "club", "mailbox")).toEqual([]);
  });

  test("B cannot correct, revert, add over or search A's contacts and corrections", async () => {
    await database.sql`INSERT INTO contacts (user_id,identifier,name,relationship) VALUES (${a},'anna@example.com','Anna','landlord')`;
    await expect(corrections.recordCorrection(b, {
      targetKind: "contact", targetKey: "anna@example.com", operation: "amend", statement: "x", fields: { name: "Hacked" },
    })).rejects.toThrow(/no contact with identifier/);
    const mine = await corrections.recordCorrection(a, {
      targetKind: "contact", targetKey: "anna@example.com", operation: "amend", statement: "Anna is the landlord.", fields: { name: "Anna A." },
    });
    expect((await corrections.listActiveCorrections(a)).map((c) => c.id)).toEqual([mine.id]);
    expect(await corrections.listActiveCorrections(b)).toEqual([]);
    await expect(corrections.revertCorrection(b, mine.id)).rejects.toMatchObject({ status: 409 });

    expect((await lookup.searchContext(a, "anna", "contact")).map((h) => h.key)).toEqual(["anna@example.com"]);
    expect(await lookup.searchContext(b, "anna", "contact")).toEqual([]);
    expect(await lookup.searchContext(b, "landlord", "correction")).toEqual([]);

    // The same address is a separate contact for B, and adding it does not edit A's row.
    await corrections.addContact(b, { identifier: "anna@example.com", relationship: "colleague" });
    await corrections.addContact(b, { identifier: "ben@example.com", name: "Ben" });
    const rows = await asSuperuser(database, (su) => su`SELECT user_id, identifier, name, relationship FROM contacts ORDER BY identifier`);
    expect(rows.filter((r: any) => r.user_id === a)).toMatchObject([{ identifier: "anna@example.com", name: "Anna A.", relationship: "landlord" }]);
    expect(rows.filter((r: any) => r.user_id === b)).toMatchObject([
      { identifier: "anna@example.com", relationship: "colleague" }, { identifier: "ben@example.com", name: "Ben" },
    ]);
    await expect(corrections.addContact(a, { identifier: "ben@example.com" })).resolves.toMatchObject({ applied: expect.stringContaining("added contact") });

    await corrections.revertCorrection(a, mine.id);
    expect((await database.sql`SELECT name FROM contacts WHERE user_id = ${a} AND identifier = 'anna@example.com'`)[0]!.name).toBe("Anna");
  });

  test("report search is limited to the account's own briefings", async () => {
    await database.sql`INSERT INTO daily_reports (user_id,report_date,full_report) VALUES (${a},'2030-06-15','Alpha briefing with unique-term-xyz')`;
    expect((await lookup.searchReports(a, "unique-term-xyz")).map((h) => h.date)).toEqual(["2030-06-15"]);
    expect(await lookup.searchReports(b, "unique-term-xyz")).toEqual([]);
  });
});
