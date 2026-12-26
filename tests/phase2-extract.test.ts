// Protects the shared extraction core (phase2-core.ts): note selection, the failure cutoff and the
// concurrency cap. Nothing here touches a database; the scoped store is covered in tests-db.
import { expect, test } from "bun:test";
import type { MailboxKind } from "../src/config/mailbox-kinds";
import type { Note } from "../src/notes/store";
import type { ExtractionInputs, ExtractionItem, ExtractionModel, ExtractionValues } from "../src/pipeline/phase2-core";

const item = {
  id: "00000000-0000-4000-8000-000000000001",
  runDate: "2026-09-30",
  sourceType: "newsletter",
  sourceName: "Test Letter",
  accountId: null,
  rawContent: "A test newsletter",
};

const { runExtractionCore } = await import("../src/pipeline/phase2-core");

function raw(id: string, sourceType: string, sourceName = "Alerts@example.test"): ExtractionItem {
  return { ...item, id, sourceType, sourceName, rawContent:id, accountId:"fixtures", userId:null,
    messageId:null, receivedAt:null, createdAt:null };
}

function note(id: string, content: string, appliesTo: Note["appliesTo"] = null): Note {
  return { id, content, appliesTo, userId:null, scope:"personal", createdAt:null, expiresAt:null,
    createdBy:"user", updatedAt:null, updatedBy:null, deletedAt:null, sourceQuestionIds:[],
    sourceKey:null, steps:[], activeFrom:null };
}

const coreDefaults: Omit<ExtractionInputs, "items"> = {
  mailboxes: new Map([["fixtures",{ kind:"personal",customInstructions:"Only fixture instructions" }],
    ["unrelated",{ kind:"personal",customInstructions:"Do not include me" }]]),
  newsletterConfig: { addresses:{ "ruled@example.test":"Ruled Letter" }, domains:{} },
  rssSourceNames: new Set(["Feed Letter"]),
  disabledSources: new Set(["Disabled Letter"]),
  prompts: { extraction:"Extract newsletter", personalClassification:"Classify mail" },
  knownContacts: [], noteRows:[], importantSenders: new Set(),
};

test("shared core caps and records only notes matching each real classification", async () => {
  const newest = "Most recent note: " + "x".repeat(425);
  const noteRows = Array.from({ length:30 }, (_, i) => note(String(i), `Applicable note ${i}`));
  noteRows.push(note("newest",newest,{ senders:["  EXAMPLE.TEST"], keywords:[" ALPHA "] }),
    note("excluded","Do not include this newer note",{ senders:["someone-else"] }));
  const saved: ExtractionValues[] = [], loads: string[][] = [], prompts: string[] = [];
  const model: ExtractionModel = async <T>(system:string, body:string) => {
    expect(body).toBe("alpha-message");
    prompts.push(system);
    return { email_category:"automated", urgency:"high", unknown_context:true, question_for_user:"Synthetic question" } as T;
  };
  const result = await runExtractionCore(item.runDate, {
    ...coreDefaults, items:[raw("alpha-message","personal_email")], noteRows,
    knownContacts:[{ identifier:"fixture@example.test",name:"Fixture",relationship:null,contextNotes:"a".repeat(350) }],
  }, {
    hasSuccessful: async () => false,
    save: async (_item, values, succeeded) => { saved.push(...values); return succeeded; },
    recordLoads: async (ids) => { loads.push(ids); },
  }, model);
  expect(result).toEqual({ items:1, skimmed:0, failed:0, concurrency:4 });
  expect(prompts).toHaveLength(1);
  const prompt = prompts[0];
  const lines = prompt.split("\n");
  const matched = JSON.parse(lines.find((line) => line.startsWith("Recent personal notes: "))!
    .slice("Recent personal notes: ".length)) as string[];
  const directory = JSON.parse(lines.find((line) => line.startsWith("Known contacts (sender directory, JSON): "))!
    .slice("Known contacts (sender directory, JSON): ".length)) as ExtractionInputs["knownContacts"];
  expect(matched).toHaveLength(30);
  expect(matched[0]).toBe(newest.slice(0,400));
  expect(matched).not.toContain("Applicable note 0");
  expect(prompt).toContain("Only fixture instructions");
  expect(prompt).not.toContain("Do not include");
  expect(directory[0].contextNotes).toBe("a".repeat(300));
  expect(loads).toEqual([["newest", ...Array.from({ length:29 }, (_,i) => String(29-i))]]);
  expect(saved).toEqual([expect.objectContaining({ rawItemId:"alpha-message", relevanceScore:4,
    effectiveRelevance:4, unknownContext:true, questionForUser:"Synthetic question", aiFailed:false })]);
  expect(saved[0]).not.toHaveProperty("userId");
});

test("failure cutoff counts only active extraction items and aborts strictly above half", async () => {
  const queue = [raw("ok","newsletter"), raw("bad","sms"), raw("disabled","newsletter","Disabled Letter"),
    raw("calendar","calendar"), raw("todo","todo"), raw("desk","web_news")];
  const seen: string[] = [], saved: ExtractionValues[] = [], loads: string[][] = [];
  const model: ExtractionModel = async <T>(_system:string, body:string) => {
    seen.push(body);
    if (body !== "ok") throw new Error("Synthetic failure");
    return { items:[], skip_reason:"No claims" } as T;
  };
  const run = (items: ExtractionItem[]) => runExtractionCore(item.runDate, { ...coreDefaults, items }, {
    hasSuccessful: async () => false,
    save: async (_item, values, succeeded) => { saved.push(...values); return succeeded; },
    recordLoads: async (ids) => { loads.push(ids); },
  }, model);
  expect(await run(queue)).toEqual({ items:2, skimmed:0, failed:1, concurrency:4 });
  expect(seen.sort()).toEqual(["bad","ok"]);
  expect(saved).toContainEqual(expect.objectContaining({ rawItemId:"ok", aiFailed:false, extractedJson:{skip_reason:"No claims"} }));
  expect(saved).toContainEqual(expect.objectContaining({ rawItemId:"bad", aiFailed:true, extractedJson:null }));
  await expect(run([...queue, raw("bad-again","personal_email")])).rejects.toThrow("2/3 items failed extraction");
  expect(loads).toEqual([[],[]]);
});

test("shared core runs at most four extractions at once and records repeated notes once", async () => {
  const waiting = Promise.withResolvers<void>(), firstWave = Promise.withResolvers<void>();
  const seen: string[] = [], loads: string[][] = [];
  const model: ExtractionModel = async <T>(_system:string, body:string) => {
    seen.push(body);
    if (seen.length === 4) firstWave.resolve();
    await waiting.promise;
    return { email_category:"general_news", urgency:"normal" } as T;
  };
  const run = runExtractionCore(item.runDate, {
    ...coreDefaults, items:Array.from({ length:6 }, (_,i) => raw("scope-" + i, "sms")),
    noteRows:[note("always","Fictional account note")],
  }, {
    hasSuccessful: async () => false,
    save: async (_item, _values, succeeded) => succeeded,
    recordLoads: async (ids) => { loads.push(ids); },
  }, model);
  await firstWave.promise;
  expect(seen).toHaveLength(4);
  waiting.resolve();
  expect(await run).toEqual({ items:6, skimmed:0, failed:0, concurrency:4 });
  expect(seen).toHaveLength(6);
  expect(loads).toEqual([["always"]]);
});

// A classifier verdict is an opinion that changes between runs, so these pin what it may and may not do on its own.
const claim = { headline:"A development", topic_tags:[], key_claim:"It happened", substance:"fact", entities:[], relevance_score:4 };
const publication = { type:"automated", email_category:"general_news", is_publication:true, urgency:"low", action_required:null,
  unknown_context:true, question_for_user:"Who is this?" };

async function read(
  verdict: Record<string, unknown>, opts: { kind?: MailboxKind; from?: string; items?: unknown[]; sourceType?: string } = {},
) {
  const systems: string[] = [];
  const saved: { values: ExtractionValues[]; news?: string }[] = [];
  const mail = { ...raw("mail", opts.sourceType ?? "personal_email"), rawContent:`Subject: Issue 4\nFrom: ${opts.from ?? '"A Letter" <hello@letter.example.test>'}\n\nBody` };
  await runExtractionCore(item.runDate, {
    ...coreDefaults, items:[mail], mailboxes:new Map([["fixtures",{ kind:opts.kind ?? "personal",customInstructions:null }]]),
  }, {
    hasSuccessful: async () => false,
    save: async (_item, values, succeeded, news) => { saved.push({ values, news }); return succeeded; },
    recordLoads: async () => {},
  }, async <T>(system: string) => {
    systems.push(system);
    return (system === "Extract newsletter" ? { items:opts.items ?? [claim], skip_reason:null } : { ...publication, ...verdict }) as T;
  });
  return { ...saved[0]!, json:saved[0]!.values[0]!.extractedJson as Record<string, unknown>, systems };
}

test("a publication is read as news in a personal, work or news mailbox, under its own name", async () => {
  for (const kind of ["personal","work","news"] as const) {
    const result = await read({}, { kind });
    expect(result.news).toBe("A Letter");
    expect(result.values).toEqual([expect.objectContaining({ relevanceScore:4, extractedJson:claim })]);
  }
  // Judged on its own, so the wrong category does not lose it.
  expect((await read({ email_category:"automated" })).news).toBe("A Letter");
});

test("one wrong verdict cannot take a mail away: anything addressed to the reader stays mail", async () => {
  for (const contradiction of [
    { email_category:"personal_important" }, { urgency:"high" }, { action_required:"Reply by Friday" },
    { type:"invitation" }, { type:"invoice" }, { type:"personal" }, { is_publication:false }, { is_publication:undefined },
  ]) {
    const result = await read(contradiction);
    expect(result.news).toBeUndefined();
    expect(result.json).toMatchObject({ mailbox:"personal", ...JSON.parse(JSON.stringify(contradiction)) });
    expect(result.systems).toHaveLength(1);
  }
  expect((await read({}, { sourceType:"sms" })).news).toBeUndefined();
});

test("a mail in which the news reading finds no claim stays the mail it was", async () => {
  for (const items of [[], [{ ...claim, substance:"teaser" }]]) {
    const result = await read({}, { items });
    expect(result.news).toBeUndefined();
    expect(result.json).toMatchObject({ email_category:"general_news", mailbox:"personal" });
  }
});

test("a sender rule outranks the classifier except on mail that needs the reader; muted and feed sources stay out", async () => {
  const from = "Someone <ruled@example.test>";
  expect((await read({ email_category:"spam", is_publication:false }, { from })).news).toBe("Ruled Letter");
  expect((await read({ email_category:"spam", is_publication:false }, { from, kind:"spam" })).news).toBe("Ruled Letter");
  expect((await read({ email_category:"personal_important" }, { from })).news).toBeUndefined();
  expect((await read({}, { from:"Disabled Letter <x@example.test>" })).news).toBeUndefined();
  expect((await read({}, { from:"Feed Letter <x@example.test>" })).news).toBeUndefined();
});

test("a spam mailbox gives no news without a rule, asks nothing and is judged as one; work is judged as work", async () => {
  const spam = await read({}, { kind:"spam" });
  expect(spam.news).toBeUndefined();
  expect(spam.json.mailbox).toBe("spam");
  expect(spam.values[0]).toMatchObject({ unknownContext:false, questionForUser:null });
  expect(spam.systems[0]).toContain("throwaway address");
  expect((await read({ is_publication:false }, { kind:"work" })).systems[0]).toContain("work account");
  expect((await read({ is_publication:false })).systems[0]).toBe("Classify mail");
});
