// Phase 5: stage two of the extraction/synthesis split. Builds the JSON payloads for Section 1,
// Section 2 and the News editor from the Phase 3 `ContextPayload` and calls `synthesize` (Section 1
// after its repeat judge, `section1-repeats.ts`, has left out what the reader was told); called by
// `run.ts`. The prompts are the active versions (`activePrompt`), not imported constants. The
// section outputs must keep the heading shape `report-json.ts` parses.
import { activePrompt, type PromptSection } from "../ai/active-prompts";
import { synthesize, type CallOptions } from "../ai/openai";
import type { ContextPayload } from "./phase3-context";
import type { ExtractionWithSource } from "./gate-items";
import type { QuestionAnswer } from "./phase4-questiongate";
import { editorPayload, finishNewsSection, type NewsItem } from "../news/format";
import type { NewsExtraction } from "../news/validate";
import { extractions, rawItems } from "../db";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { and, eq, inArray } from "drizzle-orm";
import { selectNotes } from "../notes/select";
import { withMailOverview } from "./mail-reading";
import { SECTION1_CAPACITY } from "./section1-handoff";
import { recentlyTold } from "./told";
import { judgeSection1Repeats } from "./section1-repeats";
import { renderSection1Fallback } from "./section1-fallback";
import { renderSection2Fallback } from "./section2-fallback";
import type { ReportedStory } from "../news/validate";
import { squash } from "../util/text";
import { splitMail } from "../util/mail-text";
import { BRIEFING_SECTION_OPTS, buildSection1Payload, buildSection2Payload } from "./section-payloads";
import { withUnreadMails, withUnreadNewsletters } from "./unread";

export interface SynthesisResult {
  section1: string;
  section2: string;
  /** The News section, ready to place: refs are extraction ids and links are attached. May be "". */
  news: string;
  tokensIn: number;
  tokensOut: number;
  /** Every model call behind the report: syntheses and news desks alike. */
  aiCalls: number;
}

export function newsItemsOf(items: ExtractionWithSource[]): NewsItem[] {
  return items.map((i) => ({ id: i.extraction.id, story: i.extraction.extractedJson as NewsExtraction }));
}

/**
 * What the reader was told on the last days, for Section 1 to skip. The memory is a convenience: a
 * failed read costs the repeat guard for one run, never the briefing.
 */
async function alreadyTold(user: TenantId, runDate: string): Promise<ReportedStory[]> {
  try {
    return await recentlyTold(user, runDate);
  } catch (err) {
    console.error("[Phase 5] Could not read what was already told, Section 1 runs without it:", err);
    return [];
  }
}

/** Today's News section as told stories: the reader reads it a screen before Section 1. */
function todaysNews(ctx: ContextPayload, runDate: string): ReportedStory[] {
  return ctx.newsItems.map((i) => {
    const story = i.extraction.extractedJson as NewsExtraction;
    return { date: runDate, headline: story.headline, urls: [], summary: squash(story.key_claim, 240) };
  });
}

// The prompt is resolved here rather than imported, so activating a version on /prompts takes
// effect on the next run without a deploy. `activePrompt` falls back to the code constant.
async function synthesizeSection(
  user: TenantId,
  name: string,
  section: PromptSection,
  payload: string,
  opts: CallOptions = {},
) {
  const prompt = await activePrompt(user, section);
  const label = prompt.source === "db" ? `prompt v${prompt.version}` : "code prompt";
  console.log(`[Phase 5] ${name} synthesis starting (${label})`);
  const result = await synthesize(prompt.text, payload, opts);
  console.log(`[Phase 5] ${name} done - ${result.tokensIn} in, ${result.tokensOut} out`);
  return result;
}

/** What Section 1 is written from: the day's items, what the reader was told, and the repeat judge's verdict. */
async function loadSection1Inputs(user: TenantId, ctx: ContextPayload, runDate: string) {
  const selected = ctx.newsletterItems.slice(0, SECTION1_CAPACITY);
  const told = await alreadyTold(user, runDate);
  const judgeUsage = { tokensIn: 0, tokensOut: 0 };
  const verdict = await judgeSection1Repeats(user, selected, [...told, ...todaysNews(ctx, runDate)], judgeUsage);
  return { selected, told, judgeUsage, verdict };
}

type Section1Inputs = Awaited<ReturnType<typeof loadSection1Inputs>>;

/** One load shared by every attempt at Section 1, so writing it again does not pay for the judge again. */
export function shareSection1Inputs(user: TenantId, ctx: ContextPayload, runDate: string): () => Promise<Section1Inputs> {
  let cached: Promise<Section1Inputs> | null = null;
  return () => cached ??= loadSection1Inputs(user, ctx, runDate).catch((err) => {
    cached = null;
    throw err;
  });
}

/**
 * Side effect: marks the first SECTION1_CAPACITY items `extractions.synthesis_handoff = 'sent'`,
 * except those the repeat judge left out as already told, which are marked `already_told`.
 * A caller that retries passes one `shareSection1Inputs` loader to every attempt.
 */
export async function runSection1(
  user: TenantId,
  ctx: ContextPayload,
  runDate: string,
  loadInputs = shareSection1Inputs(user, ctx, runDate),
) {
  const { selected, told, judgeUsage, verdict } = await loadInputs();
  const sent = verdict ? selected.filter((i) => !verdict.repeats.has(i.extraction.id)) : selected;
  const payload = buildSection1Payload(ctx, runDate, sent, told, verdict);
  const result = await synthesizeSection(user, "Section 1","section1", payload, BRIEFING_SECTION_OPTS);
  await markHandoff(user, sent, "sent");
  await markHandoff(user, selected.filter((i) => !sent.includes(i)), "already_told");
  return {
    text: withUnreadNewsletters(result.text, ctx.unread, runDate),
    tokensIn: result.tokensIn + judgeUsage.tokensIn, tokensOut: result.tokensOut + judgeUsage.tokensOut,
  };
}

async function markHandoff(user: TenantId, items: ExtractionWithSource[], handoff: string) {
  if (items.length === 0) return;
  await withPipelineUser(user, (tx) => tx.update(extractions)
    .set({ synthesisHandoff: handoff })
    .where(and(eq(extractions.userId, user), inArray(extractions.id, items.map((item) => item.extraction.id)))));
}

/**
 * Section 1 without the model, for when `runSection1` has used up its retries (flex and the standard
 * tier both gave nothing): the items as extracted, so the day's data still reaches the reader. Takes
 * the same shared loader as `runSection1`; if even that fails, the gate's own selection is used and
 * no repeat verdict applies. Marks only the items it shows as `sent`. Makes no model call.
 */
export async function runSection1Fallback(
  user: TenantId,
  ctx: ContextPayload,
  runDate: string,
  loadInputs = shareSection1Inputs(user, ctx, runDate),
) {
  const inputs = await loadInputs().catch(() => null);
  const selected = inputs?.selected ?? ctx.newsletterItems.slice(0, SECTION1_CAPACITY);
  const { text, shown } = renderSection1Fallback(selected, inputs?.verdict ?? null);
  await markHandoff(user, shown, "sent").catch((err) => console.error("[Phase 5] Could not mark the fallback Section 1 items as sent:", err));
  return {
    text: withUnreadNewsletters(text, ctx.unread, runDate),
    tokensIn: inputs?.judgeUsage.tokensIn ?? 0, tokensOut: inputs?.judgeUsage.tokensOut ?? 0,
  };
}

export async function runSection2(user: TenantId, ctx: ContextPayload, runDate: string, questionAnswers: QuestionAnswer[] = []) {
  const result = await synthesizeSection(user, "Section 2","section2", buildSection2Payload(ctx, runDate, questionAnswers), BRIEFING_SECTION_OPTS);
  return { ...result, text: withMailOverview(withUnreadMails(result.text, ctx.unread, runDate), ctx.mailOverview) };
}

/** The subjects of the mails Section 2 is about, by raw item id: the extraction does not keep them. */
async function subjectsOf(user: TenantId, items: ExtractionWithSource[]): Promise<Map<string, string>> {
  const ids = items.flatMap((i) => (i.sourceType === "personal_email" && i.extraction.rawItemId ? [i.extraction.rawItemId] : []));
  if (ids.length === 0) return new Map();
  const rows = await withPipelineUser(user, (tx) => tx.select({ id: rawItems.id, raw: rawItems.rawContent }).from(rawItems)
    .where(and(eq(rawItems.userId, user), inArray(rawItems.id, ids))));
  return new Map(rows.map((row) => [row.id, splitMail(row.raw).subject ?? ""]));
}

/**
 * Section 2 without the model, for when `runSection2` has used up its retries (flex and the standard
 * tier both gave nothing): mails, appointments and due to-dos as a plain list. Makes no model call, and
 * works without the subjects if they cannot be read.
 */
export async function runSection2Fallback(user: TenantId, ctx: ContextPayload, runDate: string) {
  const subjects = await subjectsOf(user, ctx.personalItems).catch((err) => {
    console.error("[Phase 5] Could not read the mail subjects, the fallback Section 2 names the senders only:", err);
    return new Map<string, string>();
  });
  const text = renderSection2Fallback({
    personalItems: ctx.personalItems, subjects, contacts: ctx.knownContacts,
    calendarItems: ctx.calendarItems, todoItems: ctx.todoItems, mailOverview: ctx.mailOverview, unread: ctx.unread,
  }, runDate);
  return { text, tokensIn: 0, tokensOut: 0 };
}

/**
 * The News section: the editor over the news stories that passed the gate. Returns an empty
 * section, and makes no call, on a day with no stories - the desks were off, or all of them failed,
 * which the report says above the briefing rather than in an empty heading.
 */
export async function runNewsSection(user: TenantId, ctx: ContextPayload, runDate: string) {
  const items = newsItemsOf(ctx.newsItems);
  if (items.length === 0) return { text: "", tokensIn: 0, tokensOut: 0, aiCalls: 0 };

  const { payload, refs } = editorPayload(
    items,
    ctx.newsDesk.home,
    // The `news` step reads intel notes only, so the weekly meta-run's proposals never get here.
    (await selectNotes(user, "news", runDate)).map((n) => n.content),
    runDate,
  );

  const result = await synthesizeSection(user, "News","news", payload, BRIEFING_SECTION_OPTS);
  return { text: finishNewsSection(result.text, refs, ctx.newsDesk.home), tokensIn: result.tokensIn, tokensOut: result.tokensOut, aiCalls: 1 };
}
