// Section 1 written by code, the last resort when the model cannot be reached on flex or standard: the
// day's extracted items as bullets under `## Intelligence Briefing`, in the shape `report-json.ts` parses.
// Pure, so it is testable; `phase5-synthesis.ts` runs it and marks the shown items as handed off.
import { squash } from "../util/text";
import type { ExtractionWithSource } from "./gate-items";
import type { Section1Verdict } from "./section1-repeats";

/** Entries under their own domain heading before the rest go to "Also noted". */
export const FALLBACK_MAIN_ENTRIES = 20;
export const FALLBACK_ALSO_NOTED_ENTRIES = 10;

export const FALLBACK_NOTE = "_The model did not answer in time, so this section lists today's items as they were extracted, without a written summary._";

interface Claim { headline?: unknown; key_claim?: unknown; substance?: unknown; topic_tags?: unknown }

/** A model-free line: no markup that the parser or the refs resolver would read as structure. */
function plain(value: unknown, max: number): string {
  return typeof value === "string" ? squash(value.replace(/<!--/g, "").replace(/\*/g, ""), max) : "";
}

function domainOf(claim: Claim): string {
  const tag = Array.isArray(claim.topic_tags) ? claim.topic_tags.find((t) => typeof t === "string" && t.trim()) : undefined;
  return typeof tag === "string" ? tag.trim() : "Other";
}

/**
 * `items` arrive in the gate's order and already limited to Section 1's capacity. Left out: teasers
 * (the extraction says they name a topic without saying anything), items the repeat judge found already
 * told, and all but the first of an article or a same-story group. Returns the section and the items
 * it shows, which the caller marks `sent`.
 */
export function renderSection1Fallback(items: ExtractionWithSource[], verdict: Section1Verdict | null): { text: string; shown: ExtractionWithSource[] } {
  const seen = new Set<string>();
  const candidates: { item: ExtractionWithSource; claim: Claim }[] = [];
  for (const item of items) {
    const { id, rawItemId, extractedJson } = item.extraction;
    const claim = (extractedJson ?? {}) as Claim;
    if (claim.substance === "teaser" || verdict?.repeats.has(id)) continue;
    if (!plain(claim.headline, 200) && !plain(claim.key_claim, 400)) continue;
    const key = verdict?.groups.get(id) ?? `article:${rawItemId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ item, claim });
  }

  const main = candidates.slice(0, FALLBACK_MAIN_ENTRIES);
  const domains = new Map<string, typeof main>();
  for (const entry of main) domains.set(domainOf(entry.claim), [...(domains.get(domainOf(entry.claim)) ?? []), entry]);

  const bullet = ({ item, claim }: (typeof main)[number], prefix = "") => {
    const headline = plain(claim.headline, 200);
    const update = verdict?.updates.has(item.extraction.id) ? "UPDATE: " : "";
    const parts = [headline ? `**${update}${headline}**` : "", plain(claim.key_claim, 400), `<!--refs:${item.extraction.id}-->`];
    return `- ${prefix}${parts.filter(Boolean).join(" ")}`;
  };

  // A domain with one entry, like the prompt says, goes under "Also noted" led by its name.
  const sections: string[] = [];
  const noted: string[] = [];
  const shown: ExtractionWithSource[] = [];
  for (const [domain, entries] of domains) {
    shown.push(...entries.map((e) => e.item));
    if (entries.length === 1) noted.push(bullet(entries[0]!, `**${domain}:** `));
    else sections.push(`### ${domain}\n\n${entries.map((e) => bullet(e)).join("\n")}`);
  }
  for (const entry of candidates.slice(FALLBACK_MAIN_ENTRIES, FALLBACK_MAIN_ENTRIES + FALLBACK_ALSO_NOTED_ENTRIES)) {
    shown.push(entry.item);
    noted.push(bullet(entry));
  }
  if (noted.length > 0) sections.push(`### Also noted\n\n${noted.join("\n")}`);

  return { text: ["## Intelligence Briefing", FALLBACK_NOTE, ...sections].join("\n\n"), shown };
}
