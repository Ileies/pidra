/**
 * Which of a run's new mails get a model call of their own, so that a flooded mailbox bounds what a briefing costs and how
 * long it takes instead of stopping it (owner's decision, 2026-12-25). Runs inside Phase 2 before the per-item calls:
 *
 *   1. more than `SKIM_FROM` new mails: those that share a sender are judged by their titles alone, many per call;
 *   2. more than `FULL_READS` mails still to read: the rest are judged by sender, title and first lines, and only the most
 *      important `FULL_READS` are read. Nothing but plain spam is dropped here, the others are counted in the report.
 *
 * In both, a mail the model does not clearly wave through is read in full, and so is every mail of a failed call. While the
 * model does not answer at all, what is over the limit stays open for a later try (`unjudged`).
 * A sender whose mail mattered before skips step 1, because a title cannot show that this one does not; step 2 still
 * bounds them, or one such sender could flood the run. Newsletters the reader named, RSS and SMS are always read.
 * Pure: the caller stores what comes back (phase2-core.ts).
 */
import { ModelTimeout } from "../ai/model-timeout";
import { buildPersonalEmailPrompt } from "../ai/prompts/extraction";
import { MAIL_KINDS, MAIL_SKIM_PROMPT } from "../ai/prompts/mail-skim";
import { DEFAULT_MAILBOX_KIND } from "../config/mailbox-kinds";
import type { ExtractedJson } from "../db/schema";
import { hasSenderRule, senderAddress } from "../ingest/sources";
import { splitMail } from "../util/mail-text";
import { inParallel } from "../util/parallel";
import { squash } from "../util/text";
import { classificationContextFor, type RunClassificationContext } from "./classification-context";
import { emailEffectiveRelevance } from "./email-category";
import type { ExtractionInputs, ExtractionItem, ExtractionModel, ExtractionValues } from "./phase2-core";

/** Up to this many new mails a day, every one is read in full: a title can mislead, and a normal busy day is cheap to read. */
export const SKIM_FROM = 50;
/** The most mails one run reads in full. */
export const FULL_READS = 150;

const TITLES_PER_CALL = 100;
const FIRST_LINES_PER_CALL = 50;
const FIRST_LINES_CHARS = 200;
const TITLE_CHARS = 200;

export type JudgedBy = NonNullable<ExtractedJson["judged_by"]>;

interface Verdict {
  n: number;
  verdict: "read" | "routine" | "news" | "spam";
  importance: number;
  kind: (typeof MAIL_KINDS)[number];
}

const SKIM_SCHEMA = {
  name: "mail_skim",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["mails"],
    properties: {
      mails: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["n", "verdict", "importance", "kind"],
          properties: {
            n: { type: "integer" },
            verdict: { type: "string", enum: ["read", "routine", "news", "spam"] },
            importance: { type: "integer", enum: [1, 2, 3, 4, 5] },
            kind: { type: "string", enum: MAIL_KINDS },
          },
        },
      },
    },
  },
};

/** What a mail no call judged counts as: it is read in full, in the middle of the queue. */
const UNJUDGED: Omit<Verdict, "n"> = { verdict: "read", importance: 3, kind: "other" };

export interface ReadingPlan {
  /** Gets its own model call, most important first when there were too many. */
  read: ExtractionItem[];
  /** Judged already; `values` is the row to store. */
  skimmed: { item: ExtractionItem; values: ExtractionValues }[];
  /** Over the limit though nobody looked at them, because the model did not answer. They get no row, so that a later try can still judge them. */
  unjudged: ExtractionItem[];
}

type SkimInputs = Pick<ExtractionInputs, "mailboxes" | "newsletterConfig" | "importantSenders">;

const fromOf = (item: ExtractionItem) => item.rawContent?.match(/^From: (.*)$/m)?.[1] ?? item.sourceName ?? "";
/** RSS items and SMS belong to no mailbox. */
const isMail = (item: ExtractionItem) => item.accountId !== null && (item.sourceType === "personal_email" || item.sourceType === "newsletter");

/** The contacts and everyone whose mail mattered before. */
const knownSenders = (inputs: SkimInputs, context: RunClassificationContext): ReadonlySet<string> =>
  new Set([...inputs.importantSenders, ...context.knownContacts.map((contact) => contact.identifier.toLowerCase())]);

/** One line of a skim call: a subject one sender used, for every mail that carries exactly it. */
interface Line {
  mailbox: string;
  sender: string;
  title: string;
  start: string;
  items: ExtractionItem[];
}

function linesOf(mails: ExtractionItem[]): Line[] {
  const lines = new Map<string, Line>();
  for (const item of mails) {
    const { subject, body } = splitMail(item.rawContent);
    const mailbox = item.accountId ?? "", sender = senderAddress(fromOf(item)), title = squash(subject, TITLE_CHARS);
    const key = JSON.stringify([mailbox, sender, title]);
    const line = lines.get(key);
    if (line) line.items.push(item);
    else lines.set(key, { mailbox, sender, title, start: squash(body, FIRST_LINES_CHARS), items: [item] });
  }
  // One mailbox's lines together, because a call carries one account's instructions, and one sender's, so its address is sent once.
  return [...lines.values()].sort((a, b) => a.mailbox.localeCompare(b.mailbox) || a.sender.localeCompare(b.sender));
}

/** Verdicts by item id. A call that fails, or a mail it leaves out, is missing from the result. */
async function skim(
  mails: ExtractionItem[], judgedBy: JudgedBy, inputs: SkimInputs, context: RunClassificationContext, model: ExtractionModel,
  concurrency: number, onFailure?: (error: unknown) => void,
): Promise<Map<string, Verdict>> {
  const perCall = judgedBy === "title" ? TITLES_PER_CALL : FIRST_LINES_PER_CALL;
  const calls = [...Map.groupBy(linesOf(mails), (line) => line.mailbox).values()]
    .flatMap((lines) => Array.from({ length: Math.ceil(lines.length / perCall) }, (_, i) => lines.slice(i * perCall, (i + 1) * perCall)));

  const verdicts = new Map<string, Verdict>();
  await inParallel(calls, concurrency, async (lines) => {
    const mailbox = inputs.mailboxes.get(lines[0]!.mailbox);
    const known = classificationContextFor(
      context,
      lines.map((line) => ({ sender: line.sender, text: judgedBy === "title" ? line.title : `${line.title}\n${line.start}`, mailbox: line.mailbox })),
      new Set(lines.map((line) => line.sender)),
    );
    const numbered = lines.map((line, index) => ({ line, n: index + 1 }));
    const senders = [...Map.groupBy(numbered, ({ line }) => line.sender)].map(([from, own]) => ({
      from,
      mails: own.map(({ line, n }) => ({
        n, title: line.title || "(no subject)",
        ...(line.items.length > 1 ? { count: line.items.length } : {}),
        ...(judgedBy === "first_lines" ? { start: line.start } : {}),
      })),
    }));
    try {
      const answer = await model<{ mails: Verdict[] }>(
        buildPersonalEmailPrompt(MAIL_SKIM_PROMPT, mailbox?.kind ?? DEFAULT_MAILBOX_KIND, mailbox?.customInstructions ?? null, known),
        JSON.stringify(senders),
        { schema: SKIM_SCHEMA, maxOutputTokens: 8000 },
      );
      for (const verdict of answer.mails) for (const item of lines[verdict.n - 1]?.items ?? []) verdicts.set(item.id, verdict);
    } catch (error) {
      onFailure?.(error);
    }
  });

  // A sender the reader knows is never thrown away as spam on a title: that takes reading it.
  const known = knownSenders(inputs, context);
  for (const item of mails) {
    const verdict = verdicts.get(item.id);
    if (verdict?.verdict === "spam" && known.has(senderAddress(fromOf(item)))) verdicts.set(item.id, { ...verdict, verdict: "read" });
  }
  return verdicts;
}

const CATEGORY = { read: "personal_important", routine: "automated", news: "general_news", spam: "spam" } as const;

/** The stored row of a mail that is not read in full. `overLimit` marks one that would have been, on a day with fewer mails. */
function skimmedRow(item: ExtractionItem, runDate: string, verdict: Omit<Verdict, "n">, judgedBy: JudgedBy, overLimit: boolean, mailbox: ExtractedJson["mailbox"]): ExtractionValues {
  const how = { judged_by: judgedBy, mail_kind: verdict.verdict === "spam" ? "spam" : verdict.kind, ...(overLimit ? { over_limit: true } : {}) };
  const row = { rawItemId: item.id, runDate, novelty: "new", includedInReport: false, aiFailed: false };
  if (item.sourceType === "newsletter") {
    return { ...row, extractedJson: { skip_reason: overLimit ? "over_mail_limit" : "promotional", ...how }, relevanceScore: 0, effectiveRelevance: 0 };
  }
  const category = CATEGORY[verdict.verdict], urgency = overLimit ? "normal" : "low";
  const relevance = emailEffectiveRelevance(category, urgency);
  const type = verdict.verdict === "spam" ? "spam" : verdict.verdict === "routine" ? "automated" : "unknown";
  return {
    ...row, extractedJson: { type, email_category: category, urgency, mailbox, ...how } as ExtractedJson,
    relevanceScore: relevance, effectiveRelevance: relevance,
  };
}

/** Splits `pending`, the run's items without a result yet, into what is read in full and what is judged from less. */
export async function planReading(
  runDate: string, pending: ExtractionItem[], inputs: SkimInputs, context: RunClassificationContext, model: ExtractionModel,
  concurrency: number, onFailure?: (error: unknown) => void,
): Promise<ReadingPlan> {
  if (pending.filter(isMail).length <= SKIM_FROM) return { read: pending, skimmed: [], unjudged: [] };

  const skimmed: ReadingPlan["skimmed"] = [];
  const setAside = (item: ExtractionItem, verdict: Omit<Verdict, "n">, judgedBy: JudgedBy, overLimit = false) => skimmed.push({
    item, values: skimmedRow(item, runDate, verdict, judgedBy, overLimit, inputs.mailboxes.get(item.accountId ?? "")?.kind ?? DEFAULT_MAILBOX_KIND),
  });
  // The reader named these senders as something they read.
  const { open = [], always = [] } = Object.groupBy(pending, (item) =>
    isMail(item) && !hasSenderRule(fromOf(item), inputs.newsletterConfig) ? "open" : "always");

  // A newsletter's text is its news, so its title settles nothing.
  const titled = open.filter((item) => item.sourceType === "personal_email" && !inputs.importantSenders.has(senderAddress(fromOf(item))));
  const bySender = Map.groupBy(titled, (item) => JSON.stringify([item.accountId, senderAddress(fromOf(item))]));
  const shared = [...bySender.values()].filter((mails) => mails.length > 1).flat();
  const byTitle = shared.length > 0 ? await skim(shared, "title", inputs, context, model, concurrency, onFailure) : new Map<string, Verdict>();
  const left = open.filter((item) => {
    const verdict = byTitle.get(item.id) ?? UNJUDGED;
    if (verdict.verdict === "read") return true;
    setAside(item, verdict, "title");
    return false;
  });
  if (left.length <= FULL_READS) return { read: [...always, ...left], skimmed, unjudged: [] };

  let silent = false;
  const byStart = await skim(left, "first_lines", inputs, context, model, concurrency, (error) => {
    silent ||= error instanceof ModelTimeout;
    onFailure?.(error);
  });
  const known = knownSenders(inputs, context);
  const ranked = left.flatMap((item) => {
    const verdict = byStart.get(item.id) ?? UNJUDGED;
    if (verdict.verdict === "spam") {
      setAside(item, verdict, "first_lines");
      return [];
    }
    // Being worth reading outranks the number, and a sender the reader knows breaks a tie.
    return [{ item, verdict, rank: (verdict.verdict === "read" ? 10 : 0) + verdict.importance + (known.has(senderAddress(fromOf(item))) ? 0.5 : 0) }];
  }).sort((a, b) => b.rank - a.rank || Date.parse(b.item.receivedAt ?? "") - Date.parse(a.item.receivedAt ?? "") || 0);
  const { judged = [], unjudged = [] } = Object.groupBy(ranked.slice(FULL_READS), ({ item }) => silent && !byStart.has(item.id) ? "unjudged" : "judged");
  for (const { item, verdict } of judged) setAside(item, verdict, "first_lines", true);
  return { read: [...always, ...ranked.slice(0, FULL_READS).map(({ item }) => item)], skimmed, unjudged: unjudged.map(({ item }) => item) };
}

/** What the report says about a day with too many mails, in the shape Section 2's prompt describes. */
export interface MailOverview {
  arrived: number;
  read_in_full: number;
  /** Every other mail, largest group first. */
  not_read_in_full: { kind: string; count: number }[];
  link: string;
}

/** Null unless the run had to leave mails unread over `FULL_READS`. Counts mails, not extraction rows. */
export function mailOverview(rows: { rawItemId: string | null; accountId: string | null; json: ExtractedJson | null }[], runDate: string): MailOverview | null {
  const mails = new Map(rows.filter((row) => row.accountId !== null && row.rawItemId !== null).map((row) => [row.rawItemId, row.json]));
  if (![...mails.values()].some((json) => json?.over_limit)) return null;
  const kinds = new Map<string, number>();
  for (const json of mails.values()) if (json?.judged_by) kinds.set(json.mail_kind ?? "other", (kinds.get(json.mail_kind ?? "other") ?? 0) + 1);
  const unread = [...kinds.values()].reduce((total, count) => total + count, 0);
  return {
    arrived: mails.size,
    read_in_full: mails.size - unread,
    not_read_in_full: [...kinds].map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count),
    link: `/${runDate}/triage`,
  };
}

/**
 * Section 2 with the overview in it for certain: the model writes it in the reader's language, and where it did not (or an
 * older active prompt version does not know about it) it is added in English, because mails must never go missing in silence.
 */
export function withMailOverview(section2: string, overview: MailOverview | null): string {
  if (!overview || section2.includes(`](${overview.link})`)) return section2;
  const n = (count: number) => count.toLocaleString("en-US");
  const groups = overview.not_read_in_full.map(({ kind, count }) => `${n(count)} ${kind}`).join(", ");
  const bullet = `- ${n(overview.arrived)} mails arrived and ${n(overview.read_in_full)} were read in full. The others: ${groups}. [All mails](${overview.link})`;
  const at = section2.indexOf("<!--SYSTEM");
  const body = (at < 0 ? section2 : section2.slice(0, at)).trimEnd();
  // Mentions is the last heading of the section, so its list ends where the body does.
  const heading = /^### Mentions\s*$/m.test(body) ? "\n" : "\n\n### Mentions\n";
  return `${body}${heading}${bullet}\n${at < 0 ? "" : `\n${section2.slice(at)}`}`;
}
