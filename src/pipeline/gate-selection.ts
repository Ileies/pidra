// Shared relevance computation. This module performs no reads, writes, remote calls or config lookup.
import type { extractions } from "../db/schema";
import { NEWS_SOURCE_TYPE } from "../news/config";
import { decideGate, type GateDecision } from "./gate";

export interface ExtractionWithSource {
  extraction: typeof extractions.$inferSelect;
  sourceName: string | null;
  sourceType: string;
  /** Why this item was or was not handed to synthesis. Persisted before this phase returns. */
  gate: GateDecision;
}

/** One extraction of the run with what the gate needs to know about the item it came from. */
export interface TodaysExtraction {
  extraction: typeof extractions.$inferSelect;
  sourceName: string | null;
  sourceType: string | null;
}

function namedEntities(extraction: TodaysExtraction["extraction"]): string[] {
  const entities = extraction.extractedJson?.entities;
  return Array.isArray(entities) ? entities.filter((name) => typeof name === "string") : [];
}

/**
 * Runs the gate on every extraction of the run, with the source's trust score and the
 * corroboration (how many distinct raw items name the same entities) behind each verdict.
 */
export function gateExtractions(rows: TodaysExtraction[], qualityMap: Map<string, number>): ExtractionWithSource[] {
  // A news desk story is not a newsletter's corroboration. The desks return dozens of stories
  // naming the same few countries and leaders, so counting them would lift the bonus on almost
  // every newsletter item that mentions one - a change to the newsletter bar nobody decided.
  const entityToItems = new Map<string, string[]>();
  for (const { extraction, sourceType } of rows) {
    if (sourceType === NEWS_SOURCE_TYPE) continue;
    for (const entity of namedEntities(extraction)) {
      const key = entity.toLowerCase();
      if (!entityToItems.has(key)) entityToItems.set(key, []);
      entityToItems.get(key)!.push(extraction.id);
    }
  }
  const rawItemOf = new Map(rows.map(({ extraction }) => [extraction.id, extraction.rawItemId]));

  return rows.map(({ extraction, sourceName, sourceType: rawType }) => {
    const entityNames = namedEntities(extraction);
    const relatedItemIds = new Set(entityNames.flatMap((e) => entityToItems.get(e.toLowerCase()) ?? []));
    const sourceCount = relatedItemIds.size > 0 ? new Set([...relatedItemIds].map((id) => rawItemOf.get(id))).size : 1;

    const sourceType = rawType ?? "unknown";
    const news = sourceType === NEWS_SOURCE_TYPE;
    const gate = decideGate({
      sourceType,
      aiFailed: extraction.aiFailed ?? false,
      extractedJson: (extraction.extractedJson as Record<string, unknown> | null) ?? null,
      relevanceScore: extraction.relevanceScore,
      // A desk's significance is compared as it stands: a desk has no trust score, and its
      // stories are neither corroborated nor corroborating (see above).
      trustScore: news ? 1 : qualityMap.get(sourceName ?? "") ?? 1.0,
      sourceCount: news ? 1 : sourceCount,
    });

    return { extraction: { ...extraction, effectiveRelevance: gate.effectiveRelevance }, sourceName, sourceType, gate };
  });
}
