// Current-run private gate. No calls to legacy phase 3, web/news, a connector or a model.
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { contacts, extractions, rawItems, sourceQuality } from "../db/schema";
import { requireTenantId, type TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { recordTenantLoads } from "../notes/loads";
import { matchesItem, type NoteItem } from "../notes/match";
import { isTargeted } from "../notes/narrowness";
import { MAX_ITEM_NOTES, selectTenantNotes, selectTenantStepNotes } from "../notes/select";
import { isLocalDate } from "../util/time";
import { gateExtractions, type ExtractionWithSource } from "./gate-selection";
import type { ContextPayload } from "./phase3-context";
import { handoffForOrder, orderNewsletterItems, SECTION1_CAPACITY } from "./section1-handoff";

const PRIVATE_SOURCE_TYPES = ["newsletter", "personal_email", "sms"] as const;
const PERSIST_CHUNK = 500;

// Both rows must agree on owner and date even with RLS. Retain muted private IDs for inclusion
// reset on a rerun, but exclude those rows before the gate, corroboration or any prompt.
async function loadRows(user: TenantId, day: string) {
  return withPipelineUser(user, (tx) => tx.select({
    extraction: extractions,
    sourceName: rawItems.sourceName,
    sourceType: rawItems.sourceType,
    trust: sourceQuality.trustScore,
    active: sourceQuality.isActive,
  }).from(extractions)
    .innerJoin(rawItems, and(
      eq(rawItems.id, extractions.rawItemId), eq(rawItems.userId, extractions.userId),
      eq(rawItems.runDate, extractions.runDate),
    ))
    .leftJoin(sourceQuality, and(eq(sourceQuality.userId, rawItems.userId), eq(sourceQuality.sourceName, rawItems.sourceName)))
    .where(and(
      eq(extractions.userId, user), eq(extractions.runDate, day),
      inArray(rawItems.sourceType, PRIVATE_SOURCE_TYPES),
    ))
    .orderBy(asc(extractions.id)));
}

async function persistOwnedGate(
  user: TenantId, day: string, items: ExtractionWithSource[], orderById: ReadonlyMap<string, number>,
): Promise<void> {
  for (let start = 0; start < items.length; start += PERSIST_CHUNK) {
    const batch = items.slice(start, start + PERSIST_CHUNK);
    const rows = batch.map(({ extraction, gate }) => {
      const order = orderById.get(extraction.id) ?? null;
      return sql`(${extraction.id}::uuid, ${extraction.rawItemId}::uuid, ${gate.effectiveRelevance}::real,
        ${gate.passed}::boolean, ${gate.reason}::text, ${gate.detail}::jsonb,
        ${order}::integer, ${handoffForOrder(order)}::text)`;
    });
    await withPipelineUser(user, async (tx) => {
      const written = await tx.execute<{ id: string }>(sql`
        UPDATE public.extractions AS e SET
          effective_relevance = v.effective_relevance, gate_passed = v.gate_passed, gate_reason = v.gate_reason,
          gate_detail = v.gate_detail, synthesis_order = v.synthesis_order, synthesis_handoff = v.synthesis_handoff
        FROM (VALUES ${sql.join(rows, sql`, `)})
          AS v(id, raw_item_id, effective_relevance, gate_passed, gate_reason, gate_detail, synthesis_order, synthesis_handoff)
        JOIN public.raw_items AS r ON r.id = v.raw_item_id
        LEFT JOIN public.source_quality AS q ON q.user_id = r.user_id AND q.source_name = r.source_name
        WHERE e.id = v.id AND e.raw_item_id = r.id AND e.user_id = ${user} AND e.run_date = ${day}::date
          AND r.user_id = e.user_id AND r.run_date = e.run_date AND r.source_type IN ('newsletter','personal_email','sms')
          AND q.is_active IS DISTINCT FROM FALSE
        RETURNING e.id
      `);
      if (written.length !== batch.length) throw new Error("Private gate input changed; retry this stage");
    });
  }
}

function itemForNotes(item: ExtractionWithSource): NoteItem {
  const json = item.extraction.extractedJson ?? {};
  const names = Array.isArray(json.entities) ? json.entities.filter((name) => typeof name === "string") : [];
  return { sender: item.sourceName, text: [json.headline, json.key_claim, ...names].filter(Boolean).join("\n"), entities: names };
}

/** Same matching order and cap as the briefing's current Section 1 selection. */
async function loadIntelNotes(user: TenantId, day: string, items: ExtractionWithSource[]) {
  const candidates = await selectTenantStepNotes(user, "section1", day);
  const input = items.map(itemForNotes);
  const notes = [
    ...candidates.filter((note) => !isTargeted(note.appliesTo)),
    ...candidates.filter((note) => isTargeted(note.appliesTo) && input.some((item) => matchesItem(note.appliesTo, item)))
      .slice(0, MAX_ITEM_NOTES),
  ];
  await recordTenantLoads(user, "section1", day, notes);
  return notes;
}

/** Only this account's current-run source material. The actual prompt uses only the top 30. */
export async function loadTenantPrivateContext(
  account: TenantId, date: string,
): Promise<ContextPayload & { consideredIds: string[] }> {
  const user = requireTenantId(account);
  if (!isLocalDate(date) || date.startsWith("0000-")) throw new TypeError("A valid briefing date is required");
  const rows = await loadRows(user, date);
  const active = rows.filter((row) => row.active !== false);
  const qualityMap = new Map(active.flatMap(({ sourceName, trust }) =>
    sourceName !== null && trust !== null && Number.isFinite(trust) ? [[sourceName, trust] as const] : [],
  ));
  const items = gateExtractions(active, qualityMap);
  const newsletters = orderNewsletterItems(items.filter((item) => item.gate.passed && item.sourceType === "newsletter"));
  const personalItems = items.filter((item) => item.gate.passed && (item.sourceType === "personal_email" || item.sourceType === "sms"));
  const orderById = new Map(newsletters.map((item, index) => [item.extraction.id, index + 1]));
  await persistOwnedGate(user, date, items, orderById);

  const selectedNewsletterItems = newsletters.slice(0, SECTION1_CAPACITY);
  const [notesIntel, notesPersonal, knownContacts] = await Promise.all([
    loadIntelNotes(user, date, selectedNewsletterItems),
    selectTenantNotes(user, "section2", date),
    withPipelineUser(user, (tx) => tx.select().from(contacts)
      .where(and(eq(contacts.userId, user), isNull(contacts.removedAt)))),
  ]);

  return {
    volumeSignal: newsletters.length < 10 ? "light" : newsletters.length > 25 ? "heavy" : "normal",
    highRelevanceCount: newsletters.length,
    newsletterItems: newsletters, personalItems, notesIntel, notesPersonal, knownContacts, sourceQualities: qualityMap,
    consideredIds: rows.map(({ extraction }) => extraction.id),
    activeTopics: [], revivableTopics: [], newsItems: [], calendarItems: [], todoItems: [], webSearchResults: [],
    newsDesk: { home: null, window: null, desks: [], failures: [], aiCalls: 0, searchCalls: 0, tokensIn: 0, tokensOut: 0 },
    longTermContext: { corrections: [], intelSections: "", personalSections: "", interestSections: "", generatedAt: null, problem: null },
  };
}
