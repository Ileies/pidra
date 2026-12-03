// Protects Phase 2 reruns: extraction IDs and downstream verdicts survive a rerun, and a retry replaces
// a failed placeholder. The db is an in-memory mock (mock.module below); the model call is stubbed.
import { beforeEach, expect, mock, test } from "bun:test";
import * as schema from "../src/db/schema";
import { dbModule } from "./fixtures/db";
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

type SavedExtraction = {
  id: string;
  aiFailed: boolean;
  rawItemId: string;
  extractedJson: unknown;
  gatePassed?: boolean;
  includedInReport?: boolean;
};

let saved: SavedExtraction[] = [];
let calls = 0;
let failNext = false;
let nextId = 0;

// Minimal thenable for the legacy selection chains; rows never leave this process.
const select = () => ({
  from: (table: unknown) => {
    const rows = table === schema.rawItems ? [item] : table === schema.extractions ? saved : [];
    return { where: async () => rows, then: (resolve: (rows: unknown[]) => void) => resolve(rows) };
  },
});

const db = {
  select,
  transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({
    execute: async () => undefined,
    select,
    delete: () => ({ where: async () => { saved = []; } }),
    insert: () => ({
      values: async (values: Omit<SavedExtraction, "id">[]) => {
        saved.push(...values.map((value) => ({ ...value, id: `extraction-${++nextId}` })));
      },
    }),
  }),
};

mock.module("../src/db", () => dbModule(db));
mock.module("../src/notes/select", () => ({ selectStepNotes: async () => [] }));
mock.module("../src/config/email-accounts", () => ({ loadEmailAccounts: async () => [] }));
mock.module("../src/ai/active-prompts", () => ({
  resolveActivePrompts: async () => ({
    extraction: { text: "Extract newsletter" },
    personal_classification: { text: "Classify email" },
  }),
}));
mock.module("../src/ai/openai", () => ({
  extractJson: async () => {
    calls++;
    if (failNext) {
      failNext = false;
      throw new Error("model failed");
    }
    return {
      items: [
        { headline: "One", topic_tags: [], key_claim: "First", entities: [], relevance_score: 4 },
        { headline: "Two", topic_tags: [], key_claim: "Second", entities: [], relevance_score: 3 },
      ],
      skip_reason: null,
    };
  },
}));

const { runPhase2 } = await import("../src/pipeline/phase2-extract");

beforeEach(() => {
  saved = [];
  calls = 0;
  failNext = false;
  nextId = 0;
});

test("a rerun preserves extraction IDs and downstream verdicts without adding story rows", async () => {
  await runPhase2(item.runDate);
  const ids = saved.map((row) => row.id);
  saved[0].gatePassed = true;
  saved[0].includedInReport = true;
  await runPhase2(item.runDate);

  expect(saved.map((row) => row.id)).toEqual(ids);
  expect(saved).toHaveLength(2);
  expect(saved[0].gatePassed).toBe(true);
  expect(saved[0].includedInReport).toBe(true);
  // One call per newsletter, and each claim row stores the claim as the model returned it.
  expect(calls).toBe(1);
  expect(saved[0].extractedJson).toMatchObject({ headline: "One", key_claim: "First", entities: [] });
  expect("entities_graph" in (saved[0].extractedJson as object)).toBe(false);
});

test("a retry replaces a failed placeholder with the complete newsletter result", async () => {
  failNext = true;
  await expect(runPhase2(item.runDate)).rejects.toThrow("1/1 items failed extraction");
  expect(saved).toHaveLength(1);
  expect(saved[0].aiFailed).toBe(true);

  await runPhase2(item.runDate);
  expect(saved).toHaveLength(2);
  expect(saved.every((row) => row.aiFailed === false)).toBe(true);
  expect(saved.map((row) => row.id)).toEqual(["extraction-2", "extraction-3"]);

  await runPhase2(item.runDate);
  expect(saved.map((row) => row.id)).toEqual(["extraction-2", "extraction-3"]);
  expect(calls).toBe(2);
});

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
  accountInstructions: new Map([["fixtures","Only fixture instructions"], ["unrelated","Do not include me"]]),
  disabledSources: new Set(["Disabled Letter"]),
  prompts: { extraction:"Extract newsletter", personalClassification:"Classify mail" },
  knownContacts: [], noteRows:[],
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
  expect(result).toEqual({ items:1, failed:0, concurrency:4 });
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
  expect(await run(queue)).toEqual({ items:2, failed:1, concurrency:4 });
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
  expect(await run).toEqual({ items:6, failed:0, concurrency:4 });
  expect(seen).toHaveLength(6);
  expect(loads).toEqual([["always"]]);
});
