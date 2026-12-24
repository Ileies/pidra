// Phase 2's provider- and storage-independent extraction logic. The caller supplies already
// selected rows for one run, and the persistence adapter is responsible for ownership and locks.
import type { extractions, rawItems } from "../db/schema";
import type { ExtractOptions } from "../ai/openai";
import { buildPersonalEmailPrompt, type ClassificationContext } from "../ai/prompts/extraction";
import { DEFAULT_MAILBOX_KIND, type MailboxKind } from "../config/mailbox-kinds";
import type { NewsletterConfig } from "../config/newsletter-sources";
import { hasSenderRule, newsletterName } from "../ingest/sources";
import { notesForItem } from "../notes/match";
import type { Note } from "../notes/store";
import { squash } from "../util/text";
import { emailEffectiveRelevance } from "./email-category";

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
}

export type ExtractionCounts = { items: number; failed: number; concurrency: number };

const CONCURRENCY = 4;
/** Recent notes cost tokens on every personal/sms item in a run; cap rather than send the archive. */
const MAX_CLASSIFICATION_NOTES = 30;
const NOTE_CHARS = 400;
/** The whole directory goes out on every personal/sms item; cap each entry's notes, not just the count. */
const CONTACT_NOTE_CHARS = 300;

// The only source types `extractItem` has a branch for. Todos and calendar events are read
// straight out of `raw_items` by Phase 3, so they never need a model call, and a news desk
// delivery (`web_news`) arrives with its extraction rows already written by `src/news/store.ts`.
// Keep this in sync with the branches in `extractItem`: anything missing here is silently never
// extracted, anything extra pads the failure ratio below with guaranteed successes.
const EXTRACTABLE_SOURCE_TYPES = new Set(["newsletter", "personal_email", "sms"]);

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

/** The run-wide part of the classification context; the notes stay unfiltered until an item picks the ones that apply to it. */
interface RunClassificationContext {
  knownContacts: ClassificationContext["knownContacts"];
  noteRows: Note[];
  /** Ids of the notes that went into at least one classification prompt this run; flushed to `note_loads` once. */
  usedNoteIds: Set<string>;
}

/** What `item` is classified with: the notes that apply to its sender and text, newest `MAX_CLASSIFICATION_NOTES` of them (relevance filters first, recency only trims what is left). */
function classificationContextFor(ctx: RunClassificationContext, item: ExtractionItem): ClassificationContext {
  const applicable = notesForItem(ctx.noteRows, { sender: item.sourceName, text: item.rawContent, mailbox: item.accountId });
  // `selectStepNotes` is oldest first; the cap keeps the newest.
  const used = applicable.reverse().slice(0, MAX_CLASSIFICATION_NOTES);
  for (const n of used) ctx.usedNoteIds.add(n.id);
  return { knownContacts: ctx.knownContacts, notes: used.map((n) => squash(n.content, NOTE_CHARS)) };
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
  if (await persistence.hasSuccessful(item)) return true;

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
      const prompt = buildPersonalEmailPrompt(prompts.personalClassification, kind, mailbox?.customInstructions ?? null, classificationContextFor(classificationContext, item));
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

export async function runExtractionCore(
  runDate: string,
  inputs: ExtractionInputs,
  persistence: ExtractionPersistence,
  model: ExtractionModel,
  log?: ExtractionLog,
): Promise<ExtractionCounts> {
  const { items, disabledSources, noteRows } = inputs;
  const classificationContext: RunClassificationContext = {
    knownContacts: inputs.knownContacts.map((contact) => ({
      ...contact,
      contextNotes: contact.contextNotes ? squash(contact.contextNotes, CONTACT_NOTE_CHARS) : null,
    })),
    noteRows,
    usedNoteIds: new Set(),
  };

  // Drop the types that need no model call before anything else. Previously they stayed in the
  // queue, returned true from `extractItem` without doing work, and inflated both the log line
  // and the denominator of the abort check at the end: 171 todos turned a total wipeout of
  // every newsletter and email into a 16% failure rate, well under the 50% threshold.
  const extractable = items.filter((item) => EXTRACTABLE_SOURCE_TYPES.has(item.sourceType));
  const activeItems = extractable.filter((item) => !item.sourceName || !disabledSources.has(item.sourceName));

  const passthrough = items.length - extractable.length;
  const skipped = extractable.length - activeItems.length;
  log?.onQueue?.({ items: activeItems.length, skipped, passthrough });

  const results: boolean[] = [];
  const queue = [...activeItems];
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (queue.length > 0) {
      const item = queue.shift()!;
      results.push(await extractItem(item, runDate, inputs, classificationContext, persistence, model, log));
    }
  });

  const settled = await Promise.allSettled(workers);
  const rejected = settled.find((result) => result.status === "rejected");
  if (rejected?.status === "rejected") throw rejected.reason;

  await persistence.recordLoads([...classificationContext.usedNoteIds]);

  const failed = results.filter((ok) => !ok).length;
  if (results.length > 0 && failed / results.length > 0.5) {
    throw new Error(
      `[Phase 2] ${failed}/${results.length} items failed extraction (>50%) - aborting run instead of synthesizing from a near-empty context`
    );
  }

  return { items: activeItems.length, failed, concurrency: CONCURRENCY };
}
