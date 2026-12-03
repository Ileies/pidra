// Phase 2's provider- and storage-independent extraction logic. The caller supplies already
// selected rows for one run, and the persistence adapter is responsible for ownership and locks.
import type { extractions, rawItems } from "../db/schema";
import type { ExtractOptions } from "../ai/openai";
import { buildPersonalEmailPrompt, type ClassificationContext } from "../ai/prompts/extraction";
import { notesForItem } from "../notes/match";
import type { Note } from "../notes/store";
import { squash } from "../util/text";
import { emailEffectiveRelevance } from "./email-category";

export type ExtractionItem = typeof rawItems.$inferSelect;
export type ExtractionValues = Omit<typeof extractions.$inferInsert, "userId">;
export type ExtractionModel = <T>(system: string, content: string, options?: ExtractOptions) => Promise<T>;

export interface ExtractionInputs {
  items: ExtractionItem[];
  disabledSources: ReadonlySet<string>;
  accountInstructions: ReadonlyMap<string, string | null>;
  prompts: { extraction: string; personalClassification: string };
  knownContacts: ClassificationContext["knownContacts"];
  noteRows: Note[];
}

export interface ExtractionPersistence {
  hasSuccessful(item: ExtractionItem): Promise<boolean>;
  /** Keep successful IDs on concurrent reruns; replace failed placeholders atomically. */
  save(item: ExtractionItem, values: ExtractionValues[], succeeded: boolean): Promise<boolean>;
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
  const applicable = notesForItem(ctx.noteRows, { sender: item.sourceName, text: item.rawContent });
  // `selectStepNotes` is oldest first; the cap keeps the newest.
  const used = applicable.reverse().slice(0, MAX_CLASSIFICATION_NOTES);
  for (const n of used) ctx.usedNoteIds.add(n.id);
  return { knownContacts: ctx.knownContacts, notes: used.map((n) => squash(n.content, NOTE_CHARS)) };
}

async function extractItem(
  item: ExtractionItem,
  runDate: string,
  accountCustomInstructions: string | null,
  prompts: ExtractionInputs["prompts"],
  classificationContext: RunClassificationContext,
  persistence: ExtractionPersistence,
  model: ExtractionModel,
  log?: ExtractionLog,
): Promise<boolean> {
  if (await persistence.hasSuccessful(item)) return true;

  let values: ExtractionValues[];
  let succeeded = true;
  try {
    if (item.sourceType === "newsletter") {
      const newsletterData = await model<NewsletterExtraction>(
        prompts.extraction,
        item.rawContent ?? "",
        { schema: NEWSLETTER_SCHEMA },
      );

      values = newsletterData.items.map((extracted) => ({
        rawItemId: item.id,
        runDate,
        extractedJson: extracted,
        relevanceScore: extracted.relevance_score,
        effectiveRelevance: extracted.relevance_score,
        novelty: "new",
        includedInReport: false,
        aiFailed: false,
      }));

      if (newsletterData.items.length === 0) {
        values = [{
          rawItemId: item.id,
          runDate,
          extractedJson: { skip_reason: newsletterData.skip_reason },
          relevanceScore: 0,
          effectiveRelevance: 0,
          novelty: "new",
          includedInReport: false,
          aiFailed: false,
        }];
      }
    } else if (item.sourceType === "personal_email" || item.sourceType === "sms") {
      const prompt = buildPersonalEmailPrompt(prompts.personalClassification, accountCustomInstructions, classificationContextFor(classificationContext, item));
      const classification = await model<PersonalEmailClassification>(
        prompt,
        item.rawContent ?? ""
      );

      const effectiveRelevance = emailEffectiveRelevance(classification.email_category, classification.urgency);

      values = [{
        rawItemId: item.id,
        runDate,
        extractedJson: classification,
        relevanceScore: effectiveRelevance,
        effectiveRelevance,
        novelty: "new",
        unknownContext: classification.unknown_context,
        questionForUser: classification.question_for_user,
        includedInReport: false,
        aiFailed: false,
      }];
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
  return persistence.save(item, values, succeeded);
}

export async function runExtractionCore(
  runDate: string,
  inputs: ExtractionInputs,
  persistence: ExtractionPersistence,
  model: ExtractionModel,
  log?: ExtractionLog,
): Promise<ExtractionCounts> {
  const { items, disabledSources, accountInstructions, prompts, noteRows } = inputs;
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
      const customInstructions = item.accountId ? accountInstructions.get(item.accountId) ?? null : null;
      results.push(await extractItem(item, runDate, customInstructions, prompts, classificationContext, persistence, model, log));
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
