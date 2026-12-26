// Private collection/commit boundary for the existing extraction stage. No provider or connector is imported here.
import { and, asc, eq, exists, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { resolveTenantPrompt } from "../ai/tenant-prompt-store";
import { contacts, emailAccounts, extractions, rawItems, sourceQuality } from "../db/schema";
import { MAILBOX_KINDS } from "../config/mailbox-kinds";
import { loadNewsletterConfig } from "../config/newsletter-sources";
import { loadRssFeeds } from "../config/rss-feeds";
import { requireTenantId, type TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { recordLoads } from "../notes/loads";
import { selectStepNotes } from "../notes/select";
import { isUuid } from "../util/ids";
import { isLocalDate } from "../util/time";
import type { ExtractionInputs, ExtractionItem, ExtractionPersistence, ExtractionValues } from "./phase2-core";

export type NeutralExtractionPrompts = ExtractionInputs["prompts"];

function requireRunDate(day: string): string {
  if (!isLocalDate(day) || day.startsWith("0000-")) throw new TypeError("A valid extraction date is required");
  return day;
}

/** Lower-case addresses whose personal mail to this account passed the gate on a day before `day`. */
export async function loadImportantSenders(user: TenantId, day: string): Promise<Set<string>> {
  const passed = await withPipelineUser(user, (tx) => tx.selectDistinct({ sender: rawItems.sourceName }).from(rawItems)
    .innerJoin(extractions, and(eq(extractions.userId, rawItems.userId), eq(extractions.rawItemId, rawItems.id)))
    .where(and(eq(rawItems.userId, user), eq(rawItems.sourceType, "personal_email"), lt(rawItems.runDate, day), eq(extractions.gatePassed, true))));
  return new Set(passed.flatMap(({ sender }) => (sender ? [sender.toLowerCase()] : [])));
}

/** No password, remote host or connector state is selected. The current raw account reference is the IMAP login. */
export async function loadTenantExtractionInputs(
  account: TenantId, runDate: string, neutralPrompts: NeutralExtractionPrompts,
): Promise<ExtractionInputs> {
  const user = requireTenantId(account);
  const day = requireRunDate(runDate);
  if (!neutralPrompts.extraction.trim() || !neutralPrompts.personalClassification.trim()) {
    throw new Error("Both extraction defaults must be explicitly supplied");
  }

  const [items, disabled, accounts, extraction, personalClassification, knownContacts, noteRows, newsletterConfig, feeds, importantSenders] = await Promise.all([
    withPipelineUser(user, (tx) => tx.select().from(rawItems)
      .where(and(eq(rawItems.userId, user), eq(rawItems.runDate, day)))),
    withPipelineUser(user, (tx) => tx.select({ sourceName: sourceQuality.sourceName }).from(sourceQuality)
      .where(and(eq(sourceQuality.userId, user), eq(sourceQuality.isActive, false)))),
    withPipelineUser(user, (tx) => tx.select({ login: emailAccounts.user, kind: emailAccounts.kind, customInstructions: emailAccounts.customInstructions })
      .from(emailAccounts).where(eq(emailAccounts.userId, user))
      .orderBy(asc(emailAccounts.createdAt))),
    resolveTenantPrompt(user, "extraction", neutralPrompts.extraction),
    resolveTenantPrompt(user, "personal_classification", neutralPrompts.personalClassification),
    withPipelineUser(user, (tx) => tx.select({
      identifier: contacts.identifier, name: contacts.name, relationship: contacts.relationship, contextNotes: contacts.contextNotes,
    }).from(contacts).where(and(eq(contacts.userId, user), isNull(contacts.removedAt)))),
    selectStepNotes(user, "classify", day),
    loadNewsletterConfig(user),
    loadRssFeeds(user),
    loadImportantSenders(user, day),
  ]);

  return {
    items,
    disabledSources: new Set(disabled.map((row) => row.sourceName)),
    mailboxes: new Map(accounts.map(({ login, ...mailbox }) => [login, mailbox])),
    newsletterConfig,
    rssSourceNames: new Set(feeds.map((feed) => feed.sourceName)),
    prompts: { extraction: extraction.text, personalClassification: personalClassification.text },
    knownContacts,
    noteRows,
    importantSenders,
  };
}

const text = z.string().refine((value) => !value.includes("\0"));
const score = z.number().int().min(0).max(5);
const claim = z.strictObject({
  headline: text, topic_tags: z.array(text), key_claim: text, entities: z.array(text),
  substance: z.enum(["fact", "argument", "teaser"]).optional(), relevance_score: score,
});
/** On a mail judged without reading it in full (mail-reading.ts). */
const skim = { judged_by: z.enum(["title", "first_lines"]).optional(), mail_kind: text.optional(), over_limit: z.boolean().optional() };
const skipped = z.strictObject({ skip_reason: text.nullable(), ...skim });
const classification = z.strictObject({
  type: text,
  email_category: z.enum(["personal_important", "general_news", "automated", "spam"]).optional(),
  is_publication: z.boolean().optional(), urgency: text.optional(), deadline: text.nullable().optional(), action_required: text.nullable().optional(),
  unknown_context: z.boolean().optional(), question_for_user: text.nullable().optional(), sender_known: z.boolean().optional(),
  context_conflict: z.boolean().optional(), context_conflict_detail: text.nullable().optional(),
  calendar_event_suggested: z.boolean().optional(), todo_suggested: z.boolean().optional(),
  mailbox: z.enum(MAILBOX_KINDS).optional(), ...skim,
});
const relevance = z.number().min(0).max(5).nullable();
const writeData = z.strictObject({
  rawItemId: z.string(), runDate: z.string(),
  extractedJson: z.union([claim, skipped, classification]).nullable(),
  relevanceScore: score.nullable(), effectiveRelevance: relevance,
  novelty: z.literal("new"), includedInReport: z.literal(false).optional(), aiFailed: z.boolean(),
  unknownContext: z.boolean().optional(), questionForUser: text.nullable().optional(),
});

function assertOwnedItem(user: TenantId, day: string, item: ExtractionItem) {
  if (item.userId !== user || item.runDate !== day || !isUuid(item.id)) throw new Error("Extraction input is not in this run");
}

type Insert = typeof extractions.$inferInsert;

function valuesFor(
  user: TenantId, runDate: string, rawItemId: string, sourceType: string, values: ExtractionValues[], succeeded: boolean,
): { rows: Insert[]; succeeded: boolean } {
  if (sourceType !== "newsletter" && sourceType !== "personal_email" && sourceType !== "sms") {
    throw new Error("Invalid extraction source");
  }
  // Identity belongs to the loaded item, not to any value about to be persisted. A foreign row
  // or a caller trying to set database IDs is a programming error, not a model failure to retry.
  if (values.some((row) => !row || row.rawItemId !== rawItemId || row.runDate !== runDate
    || Object.hasOwn(row, "id") || Object.hasOwn(row, "userId"))) {
    throw new Error("Invalid extraction identity");
  }
  const failed = {
    rows: [{
      userId: user, runDate, rawItemId, extractedJson: null, relevanceScore: null, effectiveRelevance: null,
      novelty: "new", aiFailed: true,
    }],
    succeeded: false,
  };
  if (!succeeded || !values.length || (sourceType !== "newsletter" && values.length !== 1)) return failed;

  const rows: Insert[] = [];
  for (const candidate of values) {
    const result = writeData.safeParse(candidate);
    if (!result.success) return failed;
    const value = result.data;
    const json = value.extractedJson;
    if (value.aiFailed || !json || value.relevanceScore === null || value.effectiveRelevance === null
      || (sourceType === "newsletter" ? "type" in json : !("type" in json))) return failed;

    // Assign all identifying fields on this boundary. The provider cannot set a database UUID,
    // ownership, a foreign reference, or a gate/report verdict.
    rows.push({
      userId: user, runDate, rawItemId,
      extractedJson: json, relevanceScore: value.relevanceScore, effectiveRelevance: value.effectiveRelevance,
      novelty: "new", includedInReport: false, aiFailed: false,
      unknownContext: value.unknownContext, questionForUser: value.questionForUser,
    });
  }
  return { rows, succeeded: true };
}

/** Every read/write closes before returning to the classifier. Only the final DB write locks the raw item. */
export function tenantExtractionPersistence(account: TenantId, runDate: string): ExtractionPersistence {
  const user = requireTenantId(account);
  const day = requireRunDate(runDate);
  const ownsItem = (id: string) => and(eq(rawItems.userId, user), eq(rawItems.runDate, day), eq(rawItems.id, id));
  const ownedExtractions = (id: string) => and(eq(extractions.userId, user), eq(extractions.rawItemId, id));

  return {
    hasSuccessful(item) {
      assertOwnedItem(user, day, item);
      return withPipelineUser(user, async (tx) => {
        const found = exists(tx.select({ id: extractions.id }).from(extractions).where(and(
          ownedExtractions(item.id), eq(extractions.runDate, day), sql`${extractions.aiFailed} IS DISTINCT FROM TRUE`,
        )));
        const [match] = await tx.select({ success: sql<boolean>`${found}`.as("successful_extraction") })
          .from(rawItems).where(and(
            ownsItem(item.id), eq(rawItems.sourceType, item.sourceType),
            sql`${rawItems.sourceName} IS NOT DISTINCT FROM ${item.sourceName}`,
            sql`${rawItems.accountId} IS NOT DISTINCT FROM ${item.accountId}`,
            sql`${rawItems.rawContent} IS NOT DISTINCT FROM ${item.rawContent}`,
          )).limit(1);
        // Fail before launching the classifier if the internal item became stale or does not exist.
        if (!match) throw new Error("Extraction input is no longer available in this run");
        return match.success;
      });
    },

    async save(item, values, succeeded, newsletterSource) {
      assertOwnedItem(user, day, item);
      // Parsing model data is independent of the write transaction.
      const pending = valuesFor(user, day, item.id, newsletterSource ? "newsletter" : item.sourceType, values, succeeded);
      return withPipelineUser(user, async (tx) => {
        const [locked] = await tx.select({
          id: rawItems.id, runDate: rawItems.runDate, sourceType: rawItems.sourceType, sourceName: rawItems.sourceName,
          accountId: rawItems.accountId, rawContent: rawItems.rawContent,
        }).from(rawItems).where(ownsItem(item.id)).for("update").limit(1);
        if (!locked || locked.sourceType !== item.sourceType || locked.sourceName !== item.sourceName
          || locked.accountId !== item.accountId || locked.rawContent !== item.rawContent) {
          throw new Error("Extraction input is no longer available in this run");
        }

        const scope = ownedExtractions(locked.id);
        const existing = await tx.select({ aiFailed: extractions.aiFailed, runDate: extractions.runDate })
          .from(extractions).where(scope);
        if (existing.some((row) => row.runDate !== locked.runDate)) throw new Error("Extraction date mismatch");
        if (existing.some((row) => row.aiFailed !== true)) return true;
        if (existing.length > 0) {
          await tx.delete(extractions).where(and(scope, eq(extractions.runDate, locked.runDate), eq(extractions.aiFailed, true)));
        }
        await tx.insert(extractions).values(pending.rows);
        // With the claims, so the item can never be a newsletter with a mail's classification or the other way round.
        if (newsletterSource && pending.succeeded) {
          await tx.update(rawItems).set({ sourceType: "newsletter", sourceName: newsletterSource }).where(ownsItem(locked.id));
        }
        return pending.succeeded;
      });
    },

    recordLoads(noteIds) {
      return recordLoads(user, "classify", day, noteIds.map((id) => ({ id })));
    },
  };
}
