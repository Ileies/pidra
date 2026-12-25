/**
 * Tunes how personal mail is told apart from newsletters (`runExtractionCore`, src/pipeline/phase2-core.ts).
 *
 *   bun run scripts/mail-dry-run.ts [--days 30] [--kind personal|work|news|spam] [--only-news] [--match substack]
 *
 * Re-reads the owner's stored personal mail of the last days with today's code and prompts and prints, per mail, the verdict
 * stored at the time next to today's. Both are the model's opinion, so judge them by the subject, never by whether they agree.
 * `--kind` treats every mailbox as that kind; `--only-news` prints only what became news, `--match` reads only mail whose
 * sender or subject contains the text. One or two real model calls per mail;
 * nothing is stored. Headers are not kept, so mail a sender rule plus list headers would settle at ingest is classified here too.
 */
import { and, eq, gte } from "drizzle-orm";
import { baseline } from "../src/ai/prompt-catalog";
import { extractJson } from "../src/ai/openai";
import { isMailboxKind } from "../src/config/mailbox-kinds";
import { ownerUserId } from "../src/db/owner";
import { extractions, rawItems } from "../src/db/schema";
import { withPipelineUser } from "../src/db/tenant";
import { decideGate } from "../src/pipeline/gate";
import { runExtractionCore, type ExtractionItem, type ExtractionValues } from "../src/pipeline/phase2-core";
import { loadTenantExtractionInputs } from "../src/pipeline/tenant-extraction-store";
import { daysAgo, utcDay } from "../src/util/time";

const arg = (name: string) => process.argv[process.argv.indexOf(`--${name}`) + 1 || process.argv.length];
const days = Number(arg("days") ?? 30);
const kind = arg("kind");
const match = arg("match")?.toLowerCase() ?? "";
if (!Number.isInteger(days) || days < 1) throw new Error("--days takes a whole number");
if (kind !== undefined && !isMailboxKind(kind)) throw new Error("--kind takes personal, work, news or spam");

const user = ownerUserId();
const today = utcDay();
const inputs = await loadTenantExtractionInputs(user, today, {
  extraction: baseline("extraction").text, personalClassification: baseline("personal_classification").text,
});
const stored = await withPipelineUser(user, (tx) => tx.select({ item: rawItems, was: extractions.extractedJson }).from(rawItems)
  .innerJoin(extractions, and(eq(extractions.userId, rawItems.userId), eq(extractions.rawItemId, rawItems.id)))
  .where(and(eq(rawItems.userId, user), eq(rawItems.sourceType, "personal_email"), gte(rawItems.runDate, daysAgo(days)))));
const subjectOf = (raw: string | null) => raw?.match(/^Subject: (.*)$/m)?.[1] ?? "";
// The same notification every morning is one case, not thirty.
const rows = [...new Map(stored.map((row) => [`${row.item.sourceName}\n${subjectOf(row.item.rawContent)}`, row])).values()]
  .filter(({ item }) => `${item.sourceName} ${subjectOf(item.rawContent)}`.toLowerCase().includes(match));
const wasById = new Map(rows.map(({ item, was }) => [item.id, (was as Record<string, unknown> | null)?.email_category]));

const onlyNews = process.argv.includes("--only-news");
let newsCount = 0;
/** Printed as each mail finishes, so an interrupted run still shows what it found. */
function report(item: ExtractionItem, values: ExtractionValues[], news: string | undefined) {
  const json = values[0]?.extractedJson as Record<string, unknown> | null;
  const passed = values.filter((value) => decideGate({
    sourceType: news ? "newsletter" : item.sourceType, aiFailed: value.aiFailed ?? false,
    extractedJson: value.extractedJson as Record<string, unknown> | null, relevanceScore: value.relevanceScore ?? null, trustScore: 1, sourceCount: 1,
  }).passed).length;
  if (news) newsCount++;
  else if (onlyNews) return;
  const verdict = news ? `NEWS ${passed}/${values.length} pass` : `${json?.email_category ?? "failed"}${passed ? " (shown)" : ""}`;
  console.log(`${verdict.padEnd(28)} was ${String(wasById.get(item.id)).padEnd(19)} ${news ?? item.sourceName} | ${subjectOf(item.rawContent).slice(0, 80)}`);
}

// Several cores side by side: each runs four calls at a time, which is meant for a nightly run, not for someone waiting.
const BATCHES = 14;
const mailboxes = kind ? new Map([...inputs.mailboxes].map(([login, box]) => [login, { ...box, kind }])) : inputs.mailboxes;
await Promise.all(Array.from({ length: BATCHES }, (_, batch) =>
  runExtractionCore(today, { ...inputs, mailboxes, readEverything: true, items: rows.filter((_row, index) => index % BATCHES === batch).map((row) => row.item) }, {
    hasSuccessful: async () => false,
    save: async (item, values, succeeded, news) => { report(item, values, news); return succeeded; },
    recordLoads: async () => {},
  }, extractJson)));
console.log(`\n${rows.length} different mails of ${stored.length}, ${newsCount} read as news`);
process.exit(0);
