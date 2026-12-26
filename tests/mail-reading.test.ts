// Protects what a flooded mailbox does to a run (src/pipeline/mail-reading.ts): when mails are judged without reading them,
// that nothing doubtful is lost that way, and that the number of full reads is bounded. Driven through the extraction core
// with a scripted model; the model's own judgement is not what is tested here.
import { expect, test } from "bun:test";
import { ModelTimeout } from "../src/ai/model-timeout";
import { decideGate } from "../src/pipeline/gate";
import { FULL_READS, mailOverview, SKIM_FROM, withMailOverview } from "../src/pipeline/mail-reading";
import { runExtractionCore, type ExtractionInputs, type ExtractionItem, type ExtractionValues } from "../src/pipeline/phase2-core";

const DAY = "2026-12-25";
let next = 0;
function mail(from: string, title: string, over: Partial<ExtractionItem> = {}): ExtractionItem {
  return { id: `m${++next}`, runDate: DAY, sourceType: "personal_email", sourceName: from, accountId: "main", userId: null, messageId: null,
    receivedAt: `2026-12-24T08:00:${String(next % 60).padStart(2, "0")}Z`, createdAt: null, rawContent: `Subject: ${title}\nFrom: Someone <${from}>\n\nBody of ${title}`, ...over };
}
const strangers = (count: number) => Array.from({ length: count }, (_, i) => mail(`person${i}@example.test`, `Letter ${i}`));

type Skimmed = { from: string; mails: { n: number; title: string; count?: number; start?: string }[] }[];
type Judge = (mail: Skimmed[number]["mails"][number], from: string) => { verdict: string; importance?: number; kind?: string } | null;

async function run(items: ExtractionItem[], judge: Judge = () => ({ verdict: "read" }), over: Partial<ExtractionInputs> = {}, done: string[] = []) {
  const skims: { system: string; senders: Skimmed }[] = [], read: string[] = [];
  const saved = new Map<string, ExtractionValues>();
  const counts = await runExtractionCore(DAY, {
    items, disabledSources: new Set(), mailboxes: new Map([["main", { kind: "personal", customInstructions: null }], ["work", { kind: "work", customInstructions: "Only work" }]]),
    newsletterConfig: { addresses: { "letter@example.test": "Ruled Letter" }, domains: {} }, rssSourceNames: new Set(),
    prompts: { extraction: "Extract", personalClassification: "Classify" }, knownContacts: [], noteRows: [], importantSenders: new Set(), ...over,
  }, {
    hasSuccessful: async (item) => done.includes(item.id),
    save: async (item, values, succeeded) => { saved.set(item.id, values[0]!); return succeeded; },
    recordLoads: async () => {},
  }, async <T>(system: string, body: string) => {
    if (!system.includes("You sort a reader's new mail")) {
      read.push(body.match(/^Subject: (.*)$/m)![1]!);
      return (system === "Extract" ? { items: [], skip_reason: "promotional" } : { type: "personal", email_category: "personal_important", urgency: "normal" }) as T;
    }
    const senders = JSON.parse(body) as Skimmed;
    skims.push({ system, senders });
    return { mails: senders.flatMap(({ from, mails }) => mails.flatMap((m) => {
      const verdict = judge(m, from);
      return verdict ? [{ n: m.n, importance: 3, kind: "other", ...verdict }] : [];
    })) } as T;
  });
  const json = (item: ExtractionItem) => saved.get(item.id)?.extractedJson as Record<string, unknown> | undefined;
  const gate = (item: ExtractionItem) => decideGate({ sourceType: item.sourceType, aiFailed: false, extractedJson: json(item) ?? null, relevanceScore: saved.get(item.id)!.relevanceScore ?? null, trustScore: 1, sourceCount: 1 });
  return { counts, skims, read, saved, json, gate };
}

test("up to the limit of a normal day, every new mail is read in full, whoever sent it", async () => {
  const items = Array.from({ length: SKIM_FROM }, (_, i) => mail("shop@example.test", `Order ${i}`));
  const result = await run(items);
  expect([result.skims.length, result.read.length, result.counts.skimmed]).toEqual([0, SKIM_FROM, 0]);
  // Mails an earlier attempt finished are not new, and neither RSS items nor messages are mails.
  const more = [...items, mail("shop@example.test", "One more order"), mail("feed", "Post", { sourceType: "newsletter", accountId: null }), mail("+41", "Hi", { sourceType: "sms", accountId: null })];
  expect((await run(more, undefined, {}, [items[0]!.id])).skims).toEqual([]);
});

test("past that limit, mails that share a sender are one call with the titles, the address once and no contents", async () => {
  const shop = [mail("shop@example.test", "Order shipped"), mail("shop@example.test", "Payment failed"), mail("SHOP@example.test", "Order shipped"), mail("shop@example.test", "Order delivered")];
  const single = strangers(SKIM_FROM);
  const result = await run([...shop, ...single], ({ title }) => ({ verdict: title === "Payment failed" ? "read" : "routine", kind: "orders and deliveries" }));
  expect(result.skims.map((call) => call.senders)).toEqual([[{ from: "shop@example.test", mails: [
    { n: 1, title: "Order shipped", count: 2 }, { n: 2, title: "Payment failed" }, { n: 3, title: "Order delivered" }] }]]);
  expect(result.read.sort()).toEqual([...single.map((_, i) => `Letter ${i}`), "Payment failed"].sort());
  expect(result.counts).toMatchObject({ items: SKIM_FROM + 4, skimmed: 3, failed: 0 });
  for (const item of [shop[0]!, shop[2]!, shop[3]!]) {
    expect(result.json(item)).toMatchObject({ email_category: "automated", judged_by: "title", mailbox: "personal" });
    expect(result.gate(item)).toMatchObject({ passed: false, reason: "automated_low_urgency", detail: { judgedBy: "title" } });
  }
  expect(mailOverview([...shop, ...single].map((item) => ({ rawItemId: item.id, accountId: item.accountId, json: result.saved.get(item.id)!.extractedJson as never })), DAY)).toBeNull();
});

test("one sender in two mailboxes is judged under each mailbox's own instructions, with only its own contact entry", async () => {
  const items = [mail("a@example.test", "1"), mail("a@example.test", "2"), mail("a@example.test", "3", { accountId: "work" }), mail("a@example.test", "4", { accountId: "work" }), ...strangers(SKIM_FROM)];
  const contact = (identifier: string) => ({ identifier, name: null, relationship: null, contextNotes: null });
  const { skims } = await run(items, undefined, { knownContacts: [contact("A@example.test"), contact("b@example.test")] });
  expect(skims.map((call) => call.senders[0]!.mails.map((m) => m.title))).toEqual([["1", "2"], ["3", "4"]]);
  expect(skims.map((call) => call.system.includes("Only work"))).toEqual([false, true]);
  expect(skims.every((call) => call.system.includes("A@example.test") && !call.system.includes("b@example.test"))).toBe(true);
});

test("whatever a skim leaves open is read in full: a missing answer, a failed call, a known sender called spam", async () => {
  const pair = [mail("a@example.test", "Left out"), mail("a@example.test", "Spam")];
  const items = [...pair, ...strangers(SKIM_FROM)];
  expect((await run(items, ({ title }) => (title === "Left out" ? null : { verdict: "spam" }))).read).toContain("Left out");
  expect((await run(items, () => { throw new Error("no capacity"); })).read).toHaveLength(SKIM_FROM + 2);
  const contacts = [{ identifier: "a@example.test", name: null, relationship: null, contextNotes: null }];
  expect((await run(items, () => ({ verdict: "spam" }), { knownContacts: contacts })).read).toHaveLength(SKIM_FROM + 2);
  const unknown = await run(items, () => ({ verdict: "spam" }));
  expect(unknown.read).toHaveLength(SKIM_FROM);
  expect(unknown.gate(pair[1]!).reason).toBe("spam");
});

test("a sender whose mail mattered before is not judged by title, though the day's limit still holds for them", async () => {
  const importantSenders = new Set(["tax@example.test"]);
  const tax = (count: number) => Array.from({ length: count }, (_, i) => mail("Tax@example.test", `Notice ${i}`));
  const usual = await run([...tax(3), mail("shop@example.test", "A"), mail("shop@example.test", "B"), ...strangers(SKIM_FROM)], () => ({ verdict: "routine" }), { importantSenders });
  expect(usual.skims.map((call) => call.senders.map(({ from }) => from))).toEqual([["shop@example.test"]]);
  expect(usual.read).toEqual(expect.arrayContaining(["Notice 0", "Notice 1", "Notice 2"]));
  expect(usual.counts.skimmed).toBe(2);

  // Too many mails: never spam, first among equals, and still not more than are read in a day.
  const flooded = await run([...strangers(200), ...tax(3)], ({ title }) => ({ verdict: title.startsWith("Notice") ? "spam" : "read" }), { importantSenders });
  expect(flooded.read).toHaveLength(FULL_READS);
  expect(flooded.read.slice(0, 3).sort()).toEqual(["Notice 0", "Notice 1", "Notice 2"]);
  expect((await run(tax(400), undefined, { importantSenders })).read).toHaveLength(FULL_READS);
});

test("newsletters are not judged by title, and one the reader named is read however full the day is", async () => {
  const letters = [mail("letter@example.test", "Issue 1", { sourceType: "newsletter" }), mail("letter@example.test", "Issue 2"), mail("other@example.test", "Digest 1", { sourceType: "newsletter" }), mail("other@example.test", "Digest 2", { sourceType: "newsletter" })];
  expect((await run([...letters, ...strangers(SKIM_FROM)], () => ({ verdict: "spam" }))).read).toEqual(expect.arrayContaining(["Issue 1", "Issue 2", "Digest 1", "Digest 2"]));
  const flooded = await run([...letters, ...strangers(200)], () => ({ verdict: "spam" }));
  expect(flooded.read).toEqual(["Issue 1", "Issue 2"]);
  expect(flooded.gate(letters[2]!).reason).toBe("skipped_by_extraction");
});

test("a thousand spam mails cost a few calls, and the real mails among them are read", async () => {
  const spam = Array.from({ length: 1000 }, (_, i) => mail(`x${i}@spam.example.test`, `Win ${i}`));
  const { skims, read, counts, gate } = await run([...spam, ...strangers(30)], ({ title }) => ({ verdict: title.startsWith("Win") ? "spam" : "read" }));
  expect(skims).toHaveLength(Math.ceil(1030 / 50));
  expect(skims[0]!.senders[0]!.mails[0]).toEqual({ n: 1, title: "Letter 0", start: "Body of Letter 0" });
  expect(read).toHaveLength(30);
  expect(counts).toMatchObject({ items: 1030, skimmed: 1000, failed: 0 });
  expect(gate(spam[0]!)).toMatchObject({ reason: "spam", detail: { judgedBy: "first_lines" } });
});

test("a thousand important mails: the most important are read, the rest are counted and named in the report", async () => {
  const items = strangers(1000);
  const urgent = (title: string) => Number(title.split(" ")[1]) % 10 === 0;
  const { read, gate, json, saved } = await run(items, ({ title }) => urgent(title) ? { verdict: "read", importance: 5, kind: "requests and questions" }
    : Number(title.split(" ")[1]) % 2 ? { verdict: "routine", importance: 5, kind: "orders and deliveries" } : { verdict: "read", importance: 2, kind: "invoices and receipts" });
  expect(read).toHaveLength(FULL_READS);
  expect(read.filter(urgent)).toHaveLength(100);
  // A routine notice never takes the place of a mail that may need the reader, whatever number it was given.
  expect(read.some((title) => Number(title.split(" ")[1]) % 2)).toBe(false);
  const left = items.find((item) => json(item)?.over_limit)!;
  expect(gate(left)).toMatchObject({ passed: false, reason: "over_mail_limit" });

  const overview = mailOverview(items.map((item) => ({ rawItemId: item.id, accountId: item.accountId, json: saved.get(item.id)!.extractedJson as never })), DAY)!;
  expect(overview).toEqual({ arrived: 1000, read_in_full: 150, link: "/2026-12-25/triage",
    not_read_in_full: [{ kind: "orders and deliveries", count: 500 }, { kind: "invoices and receipts", count: 350 }] });
  const line = "- 1,000 mails arrived and 150 were read in full. The others: 500 orders and deliveries, 350 invoices and receipts. [All mails](/2026-12-25/triage)";
  expect(withMailOverview("## Personal Action Center\n### Normal\n- A\n\n<!--SYSTEM\n{}\n-->", overview)).toBe(`## Personal Action Center\n### Normal\n- A\n\n### Mentions\n${line}\n\n<!--SYSTEM\n{}\n-->`);
  expect(withMailOverview("### Mentions\n- B", overview)).toBe(`### Mentions\n- B\n${line}\n`);
  const written = "### Mentions\n- 1000 Mails kamen an. [Alle Mails](/2026-12-25/triage)";
  expect(withMailOverview(written, overview)).toBe(written);
  expect(withMailOverview("text", null)).toBe("text");
});

/** 400 mails whose reading fails; `skim` answers or fails the first look at them. Collects the ids of the rows stored as judged. */
function failingRead(judged: string[], skim: (call: number) => void) {
  let calls = 0;
  return runExtractionCore(DAY, { items: strangers(400), disabledSources: new Set(), mailboxes: new Map(), newsletterConfig: { addresses: {}, domains: {} }, rssSourceNames: new Set(),
    prompts: { extraction: "Extract", personalClassification: "Classify" }, knownContacts: [], noteRows: [], importantSenders: new Set() },
  { hasSuccessful: async () => false, save: async (item, _values, succeeded) => { if (succeeded) judged.push(item.id); return succeeded; }, recordLoads: async () => {} },
  async <T>(system: string, body: string) => {
    if (!system.includes("You sort a reader's new mail")) throw new Error("down");
    skim(++calls);
    return { mails: (JSON.parse(body) as Skimmed).flatMap(({ mails }) => mails.map(({ n }) => ({ n, verdict: "routine", importance: 1, kind: "other" }))) } as T;
  });
}

test("when reading fails, hundreds of skimmed mails do not hide it", async () => {
  const judged: string[] = [];
  await expect(failingRead(judged, () => {})).rejects.toThrow("150/150 items failed extraction");
  expect(judged).toHaveLength(250);
});

test("mails nobody looked at because the model was silent are left open for a later try, not stored as unimportant", async () => {
  const judged: string[] = [];
  await expect(failingRead(judged, () => { throw new ModelTimeout(null); })).rejects.toThrow("400/400 items failed extraction");
  expect(judged).toEqual([]);
  // Silent from the fifth of eight calls on: 200 were judged, and the 150 full reads go to those that were not.
  await expect(failingRead(judged, (call) => { if (call > 4) throw new ModelTimeout(null); })).rejects.toThrow("200/200 items failed extraction");
  expect(judged).toHaveLength(200);
});
