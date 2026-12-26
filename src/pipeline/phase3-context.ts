// Phase 3: assembles the `ContextPayload` that every Phase 4/5 step reads. Runs the relevance gate
// (`gate-items.ts`, persists the verdicts on `extractions`), the Section 1 web-search slots, and
// loads notes, contacts, calendar, todos and the long-term context. Called by `run.ts`.
import { parseJsonRows } from "../util/json";
import { extractions, activeTopics, sourceQuality, contacts, notes, rawItems } from "../db";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { claimItem } from "../notes/match";
import { selectNotesForItems } from "../notes/select";
import { eq, and, isNull, inArray } from "drizzle-orm";
import type { CalendarEvent, TodoItem } from "../ingest/google";
import { runAllSlots, type WebSearchResult } from "../search/slots";
import { loadLongTermContext, type LongTermContext } from "./long-term-context";
import { NEWS_SOURCE_TYPE } from "../news/config";
import { EMPTY_NEWS_DESK, type NewsDeskOutcome } from "../news/run";
import { orderNewsletterItems, SECTION1_CAPACITY } from "./section1-handoff";
import { revivableTopics } from "./topic-lifecycle";
import { span } from "../util/trace";
import { gateExtractions, persistGate, type ExtractionWithSource } from "./gate-items";
import { mailOverview, type MailOverview } from "./mail-reading";
import { selectSection2Notes } from "./section2-notes";
import { prioritiseTodos } from "./todos";
import type { UnreadItem } from "./unread";
import { loadUnread } from "./unread-store";

export interface ContextPayload {
  volumeSignal: "light" | "normal" | "heavy";
  highRelevanceCount: number;
  activeTopics: (typeof activeTopics.$inferSelect)[];
  revivableTopics: (typeof activeTopics.$inferSelect)[];
  /** All gate-passed newsletter claims, ordered for Section 1; only the first 30 are sent. */
  newsletterItems: ExtractionWithSource[];
  personalItems: ExtractionWithSource[];
  /** Set on a day with more mails than are read in full: what the report has to say about the others. */
  mailOverview: MailOverview | null;
  /** What Phase 2 could not read. The sections name it by code (`unread.ts`); the model is not told. */
  unread: UnreadItem[];
  /** News desk stories that passed the gate, for the News section. */
  newsItems: ExtractionWithSource[];
  /** How the news desks did on this run: the window, the home, which desks failed. */
  newsDesk: NewsDeskOutcome;
  notesIntel: (typeof notes.$inferSelect)[];
  notesPersonal: (typeof notes.$inferSelect)[];
  knownContacts: (typeof contacts.$inferSelect)[];
  sourceQualities: Map<string, number>;
  calendarItems: CalendarEvent[];
  todoItems: TodoItem[];
  webSearchResults: WebSearchResult[];
  /** Context Builder output: standing rules plus the pre-split long-term context document. */
  longTermContext: LongTermContext;
}

export async function runPhase3(
  user: TenantId,
  runDate: string,
  newsDesk: NewsDeskOutcome = EMPTY_NEWS_DESK,
  loadContext: () => Promise<LongTermContext> = () => loadLongTermContext(user),
): Promise<ContextPayload> {
  console.log(`[Phase 3] Assembling context for ${runDate}`);

  // Fetch topics first (needed for Slot 1 query generation)
  const allTopics = await withPipelineUser(user, (tx) => tx.select().from(activeTopics)
    .where(and(eq(activeTopics.userId, user), inArray(activeTopics.status, ["active", "dormant", "archived"]))));
  const topicsResult = allTopics.filter((t) => t.status === "active");
  const inactiveTopics = allTopics.filter((t) => t.status !== "active");

  const [
    todaysExtractions,
    qualityResult,
    allContacts,
    calendarRaw,
    todoRaw,
    webSearchResults,
  ] = await Promise.all([
    withPipelineUser(user, (tx) => tx
      .select({ extraction: extractions, sourceName: rawItems.sourceName, sourceType: rawItems.sourceType, accountId: rawItems.accountId })
      .from(extractions)
      .leftJoin(rawItems, and(eq(rawItems.id, extractions.rawItemId), eq(rawItems.userId, extractions.userId)))
      .where(and(eq(extractions.userId, user), eq(extractions.runDate, runDate)))),
    withPipelineUser(user, (tx) => tx.select().from(sourceQuality).where(eq(sourceQuality.userId, user))),
    withPipelineUser(user, (tx) => tx.select().from(contacts).where(and(eq(contacts.userId, user), isNull(contacts.removedAt)))),
    withPipelineUser(user, (tx) => tx.select({ rawContent: rawItems.rawContent })
      .from(rawItems)
      .where(and(eq(rawItems.userId, user), eq(rawItems.runDate, runDate), eq(rawItems.sourceType, "calendar")))),
    // Todos are one row per task, not one per task per day: Phase 1 refreshes `run_date` on
    // every task that is still open. So this reads the current snapshot, and a task that was
    // completed or deleted falls out on its own by not being refreshed.
    withPipelineUser(user, (tx) => tx.select({ rawContent: rawItems.rawContent })
      .from(rawItems)
      .where(and(eq(rawItems.userId, user), eq(rawItems.runDate, runDate), eq(rawItems.sourceType, "todo")))),
    span("phase3-websearch", () => runAllSlots(user, topicsResult, runDate)).catch((err) => {
      console.warn("[Phase 3] Web search failed, continuing without:", err);
      return [] as WebSearchResult[];
    }),
  ]);

  const calendarItems = parseJsonRows<CalendarEvent>(calendarRaw);
  const todoItems = prioritiseTodos(parseJsonRows<TodoItem>(todoRaw), runDate);
  const qualityMap = new Map(qualityResult.map((s) => [s.sourceName, s.trustScore ?? 1.0]));

  const items = gateExtractions(todaysExtractions, qualityMap);

  // Section 1 has a separate capacity after the gate. Keep the full list for counts and
  // scoring, but persist its order and every item that cannot fit in the synthesis payload.
  const newsletterItems = orderNewsletterItems(
    items.filter((i) => i.gate.passed && i.sourceType === "newsletter"),
  );
  const newsletterOrder = new Map(newsletterItems.map((item, index) => [item.extraction.id, index + 1]));
  await persistGate(user, items, newsletterOrder);

  // Section 1's notes need the items it will receive: a note targeted at a name, sender or keyword
  // loads when it matches at least one of them, so it is selected here and not with the others.
  const notesIntel = await selectNotesForItems(
    user,
    "section1",
    runDate,
    newsletterItems.slice(0, SECTION1_CAPACITY).map((item) => claimItem(item.sourceName, item.extraction.extractedJson)),
  );

  // The remaining sections receive every item the gate passed.
  const personalItems = items.filter(
    (i) => i.gate.passed && (i.sourceType === "personal_email" || i.sourceType === "sms"),
  );
  const newsItems = items.filter((i) => i.gate.passed && i.sourceType === NEWS_SOURCE_TYPE);
  const notesPersonal = await selectSection2Notes(user, runDate, personalItems, calendarItems, todoItems);
  const unread = await loadUnread(user, runDate, allContacts);
  if (unread.length > 0) console.warn(`[Phase 3] ${unread.length} item(s) were not read, the report names them without a summary`);

  // Every newsletter item that passed the gate cleared the threshold, so the two are the same
  // figure now.
  const highRelevanceCount = newsletterItems.length;
  const volumeSignal: "light" | "normal" | "heavy" =
    highRelevanceCount < 10 ? "light" : highRelevanceCount > 25 ? "heavy" : "normal";

  const longTermContext = await loadContext();
  if (longTermContext.problem) {
    // `problem` is also set when a fallback candidate succeeded, so the two cases read differently:
    // "unavailable" would be a lie about a run that did load 43k characters from an older harvest.
    // Neither is fatal - the briefing is simply less personalised without it.
    const loaded = longTermContext.intelSections || longTermContext.personalSections;
    console.warn(
      loaded
        ? `[Phase 3] long-term context loaded from an older harvest - ${longTermContext.problem}`
        : `[Phase 3] long-term context unavailable - ${longTermContext.problem}`,
    );
  }

  const gatedOut = items.length - newsletterItems.length - personalItems.length - newsItems.length;
  console.log(
    `[Phase 3] ${newsletterItems.length} newsletter items, ${personalItems.length} personal items, ` +
    `${newsItems.length} news stories ` +
    `(${gatedOut} of ${items.length} dropped at the gate - see /${runDate}/triage), ` +
    `${calendarItems.length} calendar events, ${todoItems.length} todos, volume: ${volumeSignal}, ` +
    `${webSearchResults.length} web search slot(s), ` +
    `context doc ${longTermContext.personalSections.length + longTermContext.intelSections.length} chars`
  );

  return {
    volumeSignal,
    highRelevanceCount,
    activeTopics: topicsResult,
    revivableTopics: revivableTopics(inactiveTopics, newsletterItems.slice(0, SECTION1_CAPACITY).map((item) => item.extraction.extractedJson ?? {})),
    newsletterItems,
    personalItems,
    mailOverview: mailOverview(
      todaysExtractions.map(({ extraction, accountId }) => ({ rawItemId: extraction.rawItemId, accountId, json: extraction.extractedJson })), runDate),
    unread,
    newsItems,
    newsDesk,
    notesIntel,
    notesPersonal,
    knownContacts: allContacts,
    sourceQualities: qualityMap,
    calendarItems,
    todoItems,
    webSearchResults,
    longTermContext,
  };
}
