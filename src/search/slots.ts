// Section 1's two web-search slots (1: topic deep-dive, 3: reputation monitor), run by Phase 3
// (`pipeline/phase3-context.ts`) via `runAllSlots`. Each slot costs one of the account's daily
// Brave calls (see account-key.ts). The numbers are stable ids that the payloads and the dashboard use:
// slot 2 (watched entities) is gone and its number is not reused; slots 4 and 5 are deliberately not built.
import { DAY_MS, addDays } from "../util/time";
import { rankTopicImportance } from "../pipeline/topic-lifecycle";
import { canSearchWeb } from "./account-key";
import { braveSearch, type BraveResult } from "./brave";
import { extractJson } from "../ai/openai";
import { recordLoads } from "../notes/loads";
import type { TenantId } from "../db/tenant-id";
import { notesForItem, selectStepNotes } from "../notes/select";
import type { activeTopics } from "../db";

export interface WebSearchResult {
  slot: 1 | 3;
  query: string;
  topicId?: string;
  target?: string;
  results: BraveResult[];
}

/** A topic updated this recently gets news through the newsletters already and is not searched. */
const SLOT1_REST_DAYS = 2;

/**
 * Slot 1's topic: the most important active topic that has rested, least recently updated first.
 * Never "most updates": every searched topic gained an update, won again the next day, and the
 * briefing re-told the same launch for two weeks.
 */
export function pickSlot1Topic<T extends Pick<typeof activeTopics.$inferSelect, "status" | "importance" | "lastUpdated">>(
  topics: T[],
  runDate: string,
): T | undefined {
  const active = topics.filter((t) => t.status === "active");
  const restedSince = addDays(runDate, -SLOT1_REST_DAYS);
  const rested = active.filter((t) => !t.lastUpdated || t.lastUpdated < restedSince);
  return (rested.length > 0 ? rested : active).sort((a, b) =>
    rankTopicImportance(b.importance) - rankTopicImportance(a.importance) ||
    (a.lastUpdated ?? "").localeCompare(b.lastUpdated ?? ""))[0];
}

// Slot 1: topic deep-dive
async function runSlot1(
  user: TenantId,
  topics: (typeof activeTopics.$inferSelect)[],
  runDate: string,
): Promise<WebSearchResult | null> {
  const candidate = pickSlot1Topic(topics, runDate);

  if (!candidate) return null;

  const entityNames = (candidate.sources ?? []).slice(0, 3).join(", ");
  const { query } = await extractJson<{ query: string }>(
    "You generate short web search queries (max 8 words). Return JSON: { query: string }",
    `Active topic headline: ${candidate.headline}\nKey sources/entities: ${entityNames}\nToday: ${runDate}\n\nWrite a query to find today's most recent developments.`,
  );

  const { results } = await braveSearch(user, query, 5);
  return { slot: 1, query, topicId: candidate.id, results };
}

// Slot 3: self/project reputation monitoring (rotating through notes with scope="search")
async function runSlot3(user: TenantId, runDate: string): Promise<WebSearchResult | null> {
  const searchTargets = notesForItem(await selectStepNotes(user, "search", runDate));

  if (searchTargets.length === 0) return null;

  // Rotate by the run date's day-of-year, so a rerun of a day searches what that day did
  const day = new Date(`${runDate}T00:00:00Z`);
  const dayOfYear = Math.floor((day.getTime() - Date.UTC(day.getUTCFullYear(), 0, 0)) / DAY_MS);
  const picked = searchTargets[dayOfYear % searchTargets.length];
  const target = picked.content;
  await recordLoads(user,"search", runDate, [picked]);
  const query = `"${target}"`;

  const { results } = await braveSearch(user, query, 5);
  return { slot: 3, query, target, results };
}

/** A failed slot is logged and skipped, so the result has 0 to 2 entries. Empty without a Brave key. */
export async function runAllSlots(
  user: TenantId,
  topics: (typeof activeTopics.$inferSelect)[],
  runDate: string,
): Promise<WebSearchResult[]> {
  if (!(await canSearchWeb(user))) return [];
  const [slot1, slot3] = await Promise.allSettled([
    runSlot1(user, topics, runDate),
    runSlot3(user, runDate),
  ]);

  const results: WebSearchResult[] = [];
  for (const r of [slot1, slot3]) {
    if (r.status === "fulfilled" && r.value) results.push(r.value);
    else if (r.status === "rejected") console.warn("[WebSearch] Slot failed:", r.reason);
  }

  console.log(`[WebSearch] ${results.length}/2 slot(s) returned results`);
  return results;
}
