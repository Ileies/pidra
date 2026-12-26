// Phase 2's provider- and storage-independent extraction logic. The caller supplies already
// selected rows for one run, and the persistence adapter is responsible for ownership and locks.
import type { extractions, rawItems } from "../db/schema";
import type { ExtractOptions } from "../ai/openai";
import { buildPersonalEmailPrompt, type ClassificationContext } from "../ai/prompts/extraction";
import { DEFAULT_MAILBOX_KIND, type MailboxKind } from "../config/mailbox-kinds";
import type { NewsletterConfig } from "../config/newsletter-sources";
import { hasSenderRule, newsletterName } from "../ingest/sources";
import type { Note } from "../notes/store";
import { inParallel } from "../util/parallel";
import { classificationContextFor, runClassificationContext, type RunClassificationContext } from "./classification-context";
import { emailEffectiveRelevance } from "./email-category";
import { planReading } from "./mail-reading";

export type ExtractionItem = typeof rawItems.$inferSelect;
export type ExtractionValues = Omit<typeof extractions.$inferInsert, "userId">;
export type ExtractionModel = <T>(system: string, content: string, options?: ExtractOptions) => Promise<T>;

export interface Mailbox {
  kind: MailboxKind;
  customInstructions: string | null;
}

export interface ExtractionInputs {
  items: ExtractionItem[];
  disabledSources: ReadonlySet<string>;
  /** By IMAP login, which is what `raw_items.account_id` holds. */
  mailboxes: ReadonlyMap<string, Mailbox>;
  newsletterConfig: NewsletterConfig;
  rssSourceNames: ReadonlySet<string>;
  prompts: { extraction: string; personalClassification: string };
  knownContacts: ClassificationContext["knownContacts"];
  noteRows: Note[];
  /** Addresses that sent a personal mail which passed the gate on an earlier day: their mails are not judged by title (`mail-reading.ts`). */
  importantSenders: ReadonlySet<string>;
  /** Give every mail its own call however many there are (`mail-reading.ts`): for tuning the classification prompt. */
  readEverything?: boolean;
}

export interface ExtractionPersistence {
  hasSuccessful(item: ExtractionItem): Promise<boolean>;
  /**
   * Keep successful IDs on concurrent reruns; replace failed placeholders atomically. With `newsletterSource` a personal mail
   * turned out to be that newsletter: `values` are newsletter claims and the raw item becomes a delivery of that source.
   */
  save(item: ExtractionItem, values: ExtractionValues[], succeeded: boolean, newsletterSource?: string): Promise<boolean>;
  recordLoads(noteIds: string[]): Promise<void>;
}

export interface ExtractionLog {
  onQueue?(counts: { items: number; skipped: number; passthrough: number }): void;
  onItemFailure?(itemId: string, error: unknown): void;
  /** A skim call failed; its mails are read in full instead. */
  onSkimFailure?(error: unknown): void;
}

/** `items` counts all of them, `skimmed` the mails among them that were judged without reading them in full. */
export type ExtractionCounts = { items: number; skimmed: number; failed: number; concurrency: number };

const CONCURRENCY = 4;
// The only source types `extractItem` has a branch for. Todos and calendar events are read
// straight out of `raw_items` by Phase 3, so they never need a model call, and a news desk
// delivery (`web_news`) arrives with its extraction rows already written by `src/news/store.ts`.
// Keep this in sync with the branches in `extractItem`: anything missing here is silently never
// extracted, anything extra pads the failure ratio below with guaranteed successes.
export const EXTRACTABLE_SOURCE_TYPES: ReadonlySet<string> = new Set(["newsletter", "personal_email", "sms"]);

interface NewsletterExtraction {
  source: string;
  date: string;
  items: {
    headline: string;
    topic_tags: string[];
    key_claim: string;
    /** "teaser" is held back by the gate (`teaser_only`); see the extraction prompt. */
    substance?: "fact" | "argument" | "teaser";
    entities: string[];
    relevance_score: number;
  }[];
  skip_reason: string | null;
}

const STRING = { type: "string" };
const strictObject = (properties: Record<string, unknown>) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});

// Strict, so a field can neither drift nor truncate into unparseable JSON. Mirrors `NewsletterExtraction`
// and the prompt's JSON shape: change all three together.
const NEWSLETTER_SCHEMA = {
  name: "newsletter_extraction",
  schema: strictObject({
    source: STRING,
    date: STRING,
    items: {
      type: "array",
      items: strictObject({
        headline: STRING,
        topic_tags: { type: "array", items: STRING },
        key_claim: STRING,
        substance: { type: "string", enum: ["fact", "argument", "teaser"] },
        entities: { type: "array", items: STRING },
        relevance_score: { type: "integer" },
      }),
    },
    skip_reason: { type: ["string", "null"] },
  }),
};

interface PersonalEmailClassification {
  type: string;
  email_category: "personal_important" | "general_news" | "automated" | "spam";
  is_publication?: boolean;
  urgency: string;
  deadline: string | null;
  action_required: string | null;
  unknown_context: boolean;
  question_for_user: string | null;
  sender_known: boolean;
  context_conflict: boolean;
  context_conflict_detail: string | null;
  calendar_event_suggested: boolean;
  todo_suggested: boolean;
}

async function extractNewsletter(item: ExtractionItem, runDate: string, prompt: string, model: ExtractionModel): Promise<ExtractionValues[]> {
  const data = await model<NewsletterExtraction>(prompt, item.rawContent ?? "", { schema: NEWSLETTER_SCHEMA });
  const base = { rawItemId: item.id, runDate, novelty: "new", includedInReport: false, aiFailed: false };
  if (data.items.length === 0) {
    return [{ ...base, extractedJson: { skip_reason: data.skip_reason }, relevanceScore: 0, effectiveRelevance: 0 }];
  }
  return data.items.map((extracted) => ({
    ...base,
    extractedJson: extracted,
    relevanceScore: extracted.relevance_score,
    effectiveRelevance: extracted.relevance_score,
  }));
}

/** Mail types that are addressed to the reader. With one of these an `is_publication` verdict contradicts itself. */
const ADDRESSED_TYPES = new Set(["invoice", "invitation", "reply_needed", "personal", "legal"]);

/**
 * The newsletter a mail may be a delivery of, or null when it must stay mail. The classifier's word alone is not enough
 * (it mistakes promotions and club notices for news, and changes its mind between runs), so anything it says that points at
 * the reader keeps the mail, and `extractItem` still moves it only if reading it as news finds something. A sender rule is the
 * reader's own word and outranks every verdict but "this needs you". A muted source stays muted, one with a feed is read there.
 */
function newsletterSourceOf(
  item: ExtractionItem, kind: MailboxKind, verdict: PersonalEmailClassification,
  inputs: Pick<ExtractionInputs, "newsletterConfig" | "rssSourceNames" | "disabledSources">,
): string | null {
  const from = item.rawContent?.match(/^From: (.*)$/m)?.[1];
  if (item.sourceType !== "personal_email" || !from) return null;

  const urgent = verdict.urgency === "critical" || verdict.urgency === "high";
  if (urgent || verdict.email_category === "personal_important") return null;
  const readsAsNews = kind !== "spam" && verdict.is_publication === true
    && !verdict.action_required && !ADDRESSED_TYPES.has(verdict.type);
  if (!readsAsNews && !hasSenderRule(from, inputs.newsletterConfig)) return null;

  const name = newsletterName(from, inputs.newsletterConfig);
  return name && !inputs.disabledSources.has(name) && !inputs.rssSourceNames.has(name) ? name : null;
}

/** Whether a newsletter reading found anything beyond bare headlines. */
function hasClaims(values: ExtractionValues[]): boolean {
  return values.some(({ extractedJson: json }) => json?.headline && (json as { substance?: string }).substance !== "teaser");
}

async function extractItem(
  item: ExtractionItem,
  runDate: string,
  inputs: ExtractionInputs,
  classificationContext: RunClassificationContext,
  persistence: ExtractionPersistence,
  model: ExtractionModel,
  log?: ExtractionLog,
): Promise<boolean> {
  const { prompts } = inputs;
  let values: ExtractionValues[];
  let succeeded = true;
  let newsletterSource: string | undefined;
  try {
    if (item.sourceType === "newsletter") {
      values = await extractNewsletter(item, runDate, prompts.extraction, model);
    } else if (item.sourceType === "personal_email" || item.sourceType === "sms") {
      const mailbox = item.accountId ? inputs.mailboxes.get(item.accountId) : undefined;
      const kind = mailbox?.kind ?? DEFAULT_MAILBOX_KIND;
      const prompt = buildPersonalEmailPrompt(prompts.personalClassification, kind, mailbox?.customInstructions ?? null, classificationContextFor(classificationContext, [{ sender: item.sourceName, text: item.rawContent, mailbox: item.accountId }]));
      const classification = await model<PersonalEmailClassification>(
        prompt,
        item.rawContent ?? ""
      );

      const source = newsletterSourceOf(item, kind, classification, inputs);
      const claims = source ? await extractNewsletter(item, runDate, prompts.extraction, model) : [];
      if (source && hasClaims(claims)) {
        values = claims;
        newsletterSource = source;
      } else {
        const effectiveRelevance = emailEffectiveRelevance(classification.email_category, classification.urgency);
        // Nobody wants to be asked who a sender to their throwaway address is.
        const asks = kind !== "spam";

        values = [{
          rawItemId: item.id,
          runDate,
          // The gate and Section 2 read the mailbox kind from here: it is the one that applied on this run.
          extractedJson: item.sourceType === "sms" ? classification : { ...classification, mailbox: kind },
          relevanceScore: effectiveRelevance,
          effectiveRelevance,
          novelty: "new",
          unknownContext: asks && classification.unknown_context,
          questionForUser: asks ? classification.question_for_user : null,
          includedInReport: false,
          aiFailed: false,
        }];
      }
    } else {
      throw new Error(`Unsupported extraction source type: ${item.sourceType}`);
    }
  } catch (err) {
    log?.onItemFailure?.(item.id, err);
    succeeded = false;
    values = [{
      rawItemId: item.id,
      runDate,
      extractedJson: null,
      relevanceScore: null,
      effectiveRelevance: null,
      novelty: "new",
      aiFailed: true,
    }];
  }
  return persistence.save(item, values, succeeded, newsletterSource);
}

/**
 * Reads every item that has no result yet; what fails stays open for the next call. Throws when more than half failed,
 * so that the caller tries again before a briefing is written from next to nothing (`run.ts`).
 */
export async function runExtractionCore(
  runDate: string,
  inputs: ExtractionInputs,
  persistence: ExtractionPersistence,
  model: ExtractionModel,
  log?: ExtractionLog,
): Promise<ExtractionCounts> {
  const { items, disabledSources, noteRows } = inputs;
  const classificationContext = runClassificationContext(inputs.knownContacts, noteRows);

  // Drop the types that need no model call before anything else. Previously they stayed in the
  // queue, returned true from `extractItem` without doing work, and inflated both the log line
  // and the denominator of the abort check at the end: 171 todos turned a total wipeout of
  // every newsletter and email into a 16% failure rate, well under the 50% threshold.
  const extractable = items.filter((item) => EXTRACTABLE_SOURCE_TYPES.has(item.sourceType));
  const activeItems = extractable.filter((item) => !item.sourceName || !disabledSources.has(item.sourceName));

  const passthrough = items.length - extractable.length;
  const skipped = extractable.length - activeItems.length;
  log?.onQueue?.({ items: activeItems.length, skipped, passthrough });

  // An earlier attempt or run of the day may have done part of the work.
  const done = await inParallel(activeItems, CONCURRENCY, (item) => persistence.hasSuccessful(item));
  const pending = activeItems.filter((_item, index) => !done[index]);
  const { read, skimmed, unjudged } = inputs.readEverything ? { read: pending, skimmed: [], unjudged: [] }
    : await planReading(runDate, pending, inputs, classificationContext, model, CONCURRENCY, log?.onSkimFailure);
  // Stored first: a run that dies while reading does not have to judge them again.
  const stored = await inParallel(skimmed, CONCURRENCY, ({ item, values }) => persistence.save(item, [values], true));
  const results = await inParallel(read, CONCURRENCY, (item) => extractItem(item, runDate, inputs, classificationContext, persistence, model, log));

  await persistence.recordLoads([...classificationContext.usedNoteIds]);

  const failedReads = results.filter((ok) => !ok).length + unjudged.length;
  const failed = stored.filter((ok) => !ok).length + failedReads;
  // Skimmed mails are left out: hundreds of them would hide that every mail worth reading failed.
  const attempted = activeItems.length - skimmed.length;
  if (attempted > 0 && failedReads / attempted > 0.5) {
    throw new Error(`[Phase 2] ${failedReads}/${attempted} items failed extraction (>50%)`);
  }

  return { items: activeItems.length, skimmed: skimmed.length, failed, concurrency: CONCURRENCY };
}
