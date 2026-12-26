// Legacy payload/report shapes must be identical in the private local run; no DB or SDK imports.
import { expect, test } from "bun:test";
import type { ExtractionWithSource } from "../src/pipeline/gate-items";
import type { ContextPayload } from "../src/pipeline/phase3-context";
import { assembleBriefingMarkdown, briefingSummary } from "../src/pipeline/report-markdown";
import { BRIEFING_SECTION_OPTS, buildSection1Payload, buildSection2Payload } from "../src/pipeline/section-payloads";

const date = "2031-04-03";
const context: ContextPayload = {
  volumeSignal: "light", highRelevanceCount: 0, activeTopics: [], revivableTopics: [],
  newsletterItems: [], personalItems: [], newsItems: [],
  newsDesk: { window: null, home: null, desks: [], failures: [], aiCalls: 0, searchCalls: 0, tokensIn: 0, tokensOut: 0 },
  notesIntel: [], notesPersonal: [], knownContacts: [], sourceQualities: new Map(),
  calendarItems: [], todoItems: [], webSearchResults: [],
  longTermContext: { corrections: [], intelSections: "", personalSections: "", interestSections: "", generatedAt: null, problem: null },
};

test("empty section payloads keep all existing empty and null fields", () => {
  expect(JSON.parse(buildSection1Payload(context, date, [], [], null))).toEqual({
    report_date: date, volume_signal: "light", high_relevance_count: 0, active_topics: [], revivable_topics: [],
    todays_items: [], notes_intel: [], news_headlines: null, already_told: null, long_term_context: null,
    context_corrections: null, web_search: { slot1_topic_deepdive: null },
  });
  expect(JSON.parse(buildSection2Payload(context, date))).toEqual({
    report_date: date, personal_items: [], question_answers: null, calendar_next_7_days: [], active_todos: [],
    known_contacts: [], notes_personal: [], long_term_context: null, context_corrections: null, web_search_mentions: null,
  });
  expect(BRIEFING_SECTION_OPTS).toEqual({
    reasoningEffort: "high", maxOutputTokens: 32_000, completeOnly: true,
    standardFallback: { reasoningEffort: "medium", maxOutputTokens: 16_000 },
  });
});

function supportedItem(id: string, type: string, data: Record<string, unknown>): ExtractionWithSource {
  return {
    sourceName: "Fictional sender", sourceType: type,
    extraction: { id, rawItemId: id + "-article", runDate: date, extractedJson: data,
      effectiveRelevance: 4, novelty: "new" } as ExtractionWithSource["extraction"],
    gate: {} as ExtractionWithSource["gate"],
  };
}

test("section builders keep existing history, corrections, provider and source field shapes", () => {
  const newsletter = supportedItem("newsletter", "newsletter", { headline: "Newsletter", entities_graph: "do not send" });
  const personal = supportedItem("mail", "personal_email", { action_required: "Read memo" });
  const scenario: ContextPayload = {
    ...context,
    personalItems: [personal], newsItems: [supportedItem("desk", "web_news", { headline: "Today's headline" })],
    knownContacts: [
      { identifier: "fixture@example.test", name: "Fixture", relationship: "colleague", priority: "high", contextNotes: "runs the studio" },
      { identifier: "plain@example.test", name: "Plain", relationship: null, priority: "normal", contextNotes: null },
    ] as ContextPayload["knownContacts"],
    webSearchResults: [
      { slot: 1, query: "first look", topicId: "fictional-topic", results: [] },
      { slot: 3, query: "mention look", target: "fictional target", results: [] },
    ],
    longTermContext: {
      ...context.longTermContext, intelSections: "Intel only", personalSections: "Personal only",
      corrections: [{ id: "context-internal-id", targetKind: "document", targetKey: "fixture", operation: "amend",
        statement: "New statement", supersedesText: "Old statement", createdAt: "2031-04-01" }],
    },
  };
  const story = { date: "2031-04-02", headline: "Earlier headline" };
  const section1 = JSON.parse(buildSection1Payload(scenario, date, [newsletter], [{ ...story, summary: "Earlier summary",
    urls: ["https://fixture.example.test/internal"] }], { repeats: new Set(), updates: new Map([["newsletter", story]]),
    groups: new Map([["newsletter", "fixture-group"]]) }));
  const answers = [{ question: "Question", answer: "Answer", about: [], answered: date }];
  const section2 = JSON.parse(buildSection2Payload(scenario, date, answers));
  const correction = [{ about: "document:fixture", operation: "amend", correct: "New statement", incorrect: "Old statement" }];
  expect(section1).toMatchObject({
    todays_items: [{ id: "newsletter", article: "newsletter-article", source: "Fictional sender",
      effective_relevance: 4, novelty: "new", headline: "Newsletter", already_told_as: story, same_story_group: "fixture-group" }],
    news_headlines: ["Today's headline"], already_told: [{ ...story, summary: "Earlier summary" }],
    long_term_context: "Intel only", context_corrections: correction,
    web_search: { slot1_topic_deepdive: { query: "first look", topic_id: "fictional-topic", results: [] } },
  });
  expect(section1.todays_items[0]).not.toHaveProperty("entities_graph");
  expect(section1.already_told[0]).not.toHaveProperty("urls");
  expect(section1.context_corrections).toEqual(correction);
  expect(section2).toMatchObject({
    personal_items: [{ id: "mail", source: "Fictional sender", source_type: "personal_email", action_required: "Read memo" }],
    question_answers: answers, long_term_context: "Personal only", context_corrections: correction,
    web_search_mentions: { query: "mention look", target: "fictional target", results: [] },
  });
  expect(section2.known_contacts).toEqual([
    { identifier: "fixture@example.test", name: "Fixture", relationship: "colleague", priority: "high", notes: "runs the studio" },
    { identifier: "plain@example.test", name: "Plain", relationship: null, priority: "normal" },
  ]);
});

test("report formatting keeps private/news/intel order, exact spacing, and Section 1 excerpt limits", () => {
  const prefix = `# Morning Briefing - ${date}\n\n---\n\n`;
  expect(assembleBriefingMarkdown(date, { section1: "Intel", section2: "Personal", news: "News" })).toBe(
    prefix + "Personal\n\n---\n\nNews\n\n---\n\nIntel",
  );
  expect(assembleBriefingMarkdown(date, { section1: "Intel  ", section2: "\nPersonal", news: " \n " })).toBe(
    prefix + "\nPersonal\n\n---\n\nIntel  ",
  );
  expect(briefingSummary("1\n2\n3\n4\n5\n6")).toBe("1 2 3 4 5");
  expect(briefingSummary("x".repeat(510) + "\nSecond")).toBe("x".repeat(500));
});
