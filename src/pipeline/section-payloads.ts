// The legacy and scoped synthesis callers share these model-facing formats. Every read and
// write happens outside this module; the context has already been assembled for one account.
import type { CallOptions } from "../ai/openai";
import { formatForPrompt } from "../context/correction-prompt";
import type { NewsExtraction, ReportedStory } from "../news/validate";
import { forModel } from "../util/extracted";
import type { ExtractionWithSource } from "./gate-items";
import type { ContextPayload } from "./phase3-context";
import type { QuestionAnswer } from "./phase4-questiongate";
import type { Section1Verdict } from "./section1-repeats";

// Null rather than an empty array, matching how every other optional block in the payload
// signals "nothing here" - the prompts already say to proceed unchanged when a field is null.
function corrections(ctx: ContextPayload) {
  const active = ctx.longTermContext.corrections;
  return active.length > 0 ? formatForPrompt(active) : null;
}

export function buildSection1Payload(
  ctx: ContextPayload,
  runDate: string,
  items: ExtractionWithSource[],
  told: ReportedStory[],
  verdict: Section1Verdict | null,
): string {
  const slot1 = ctx.webSearchResults.find((r) => r.slot === 1);

  return JSON.stringify({
    report_date: runDate,
    volume_signal: ctx.volumeSignal,
    high_relevance_count: ctx.highRelevanceCount,
    active_topics: ctx.activeTopics.map((t) => ({
      id: t.id,
      headline: t.headline,
      domain: t.domain,
      summary: t.runningSummary,
      update_count: t.updateCount,
    })),
    revivable_topics: ctx.revivableTopics.map((t) => ({
      id: t.id,
      headline: t.headline,
      domain: t.domain,
      summary: t.runningSummary,
      status: t.status,
    })),
    todays_items: items.map((i) => {
      const update = verdict?.updates.get(i.extraction.id);
      const group = verdict?.groups.get(i.extraction.id);
      return {
        id: i.extraction.id,
        source: i.sourceName,
        // Items sharing it were split out of one newsletter article.
        article: i.extraction.rawItemId,
        effective_relevance: i.extraction.effectiveRelevance,
        novelty: i.extraction.novelty,
        ...(update ? { already_told_as: update } : {}),
        ...(group ? { same_story_group: group } : {}),
        ...forModel(i.extraction.extractedJson),
      };
    }),
    notes_intel: ctx.notesIntel.map((n) => n.content),
    // What the News section of the same briefing already tells the reader. Without it Section 1
    // restates a headline the reader read a screen earlier, as analysis nobody asked for.
    news_headlines: ctx.newsItems.length > 0
      ? ctx.newsItems.map((i) => (i.extraction.extractedJson as NewsExtraction).headline)
      : null,
    // Earlier days' news stories and briefing items, so a newsletter repeating last week's deal is
    // skipped or reduced to what is new. `news_headlines` above is today's News section only.
    already_told: told.length > 0
      ? told.map(({ date, headline, summary }) => ({ date, headline, ...(summary ? { summary } : {}) }))
      : null,
    // Interests and technical profile from the Context Builder document: what the user cares
    // about, for judging which of today's items actually matter to them.
    long_term_context: ctx.longTermContext.intelSections || null,
    // The user's own corrections to the profile above. Authoritative where they conflict with
    // it - the harvested text is never rewritten, so the two are shown side by side.
    context_corrections: corrections(ctx),
    web_search: {
      slot1_topic_deepdive: slot1 ? { query: slot1.query, topic_id: slot1.topicId, results: slot1.results } : null,
    },
  });
}

export function buildSection2Payload(
  ctx: ContextPayload,
  runDate: string,
  questionAnswers: QuestionAnswer[] = [],
): string {
  const slot3 = ctx.webSearchResults.find((r) => r.slot === 3);

  return JSON.stringify({
    report_date: runDate,
    personal_items: ctx.personalItems.map((i) => ({
      id: i.extraction.id,
      source_type: i.sourceType,
      source: i.sourceName,
      ...(i.extraction.extractedJson as object),
    })),
    ...(ctx.mailOverview ? { mail_overview: ctx.mailOverview } : {}),
    question_answers: questionAnswers.length > 0 ? questionAnswers : null,
    calendar_next_7_days: ctx.calendarItems,
    active_todos: ctx.todoItems,
    known_contacts: ctx.knownContacts.map((c) => ({
      identifier: c.identifier,
      name: c.name,
      relationship: c.relationship,
      priority: c.priority,
      ...(c.contextNotes ? { notes: c.contextNotes } : {}),
    })),
    notes_personal: ctx.notesPersonal.map((n) => n.content),
    // Context Builder output: identity, commitments and standing context give the triage the
    // background it needs to know who a sender is and whether an item matters.
    long_term_context: ctx.longTermContext.personalSections || null,
    context_corrections: corrections(ctx),
    web_search_mentions: slot3 ? { target: slot3.target, query: slot3.query, results: slot3.results } : null,
  });
}

// Let reasoning finish before writing the report; the prompts bound the visible section lengths. The
// cap only stops a runaway (sections are about 1.5k visible tokens), and a reply that hits it throws
// rather than ships cut off. If flex stays silent, the standard tier answers at lower effort.
export const BRIEFING_SECTION_OPTS: CallOptions = {
  reasoningEffort: "high",
  maxOutputTokens: 32_000,
  completeOnly: true,
  standardFallback: { reasoningEffort: "medium", maxOutputTokens: 16_000 },
};
