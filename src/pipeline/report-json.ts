/**
 * The report's structured form: a deterministic markdown parser (no model call), run by Phase 6
 * (`phase6-memory.ts`) and stored in `daily_reports.report_json`. Read by the dashboard report page
 * and by `audio/chapters.ts`.
 *
 * The structure it expects (headings, `<!--refs:-->` anchors) is pinned by the synthesis prompts in
 * `../ai/prompts/`, so prompt and parser must change together. `full_report` stays the source of
 * truth: when either section heading is missing the parser returns null and the dashboard falls
 * back to rendering the markdown.
 */

/** 2 added `news`. A version-1 row simply has none, which reads the same as a day without news. */
export const REPORT_JSON_VERSION = 2;

export type Urgency = "critical" | "high" | "normal" | "mentions";

export interface ReportEntry {
  /** Markdown fragment. Rendering and sanitising belong to the dashboard, so no HTML here. */
  md: string;
  /** Extraction ids this entry was anchored to, taken out of the `<!--refs:-->` comment. */
  refIds: string[];
}

export interface ReportJson {
  version: typeof REPORT_JSON_VERSION;
  date: string;
  /** Section 2, which the dashboard renders first at every width: it is the actionable half. */
  personal: { urgency: Urgency; entries: ReportEntry[] }[];
  /**
   * The News section, grouped under the headings the editor wrote ("Top stories", the home area,
   * one per field, ...). Rendered between the two others. Empty on a day without news desks.
   */
  news: { group: string; entries: ReportEntry[] }[];
  /** Section 1. */
  intel: { domain: string; entries: ReportEntry[] }[];
  alsoNoted: ReportEntry[];
}

const SYSTEM_BLOCK = /<!--SYSTEM[\s\S]*?-->/g;
const REFS = /<!--refs:([^>]*)-->/g;

/** `### High priority` and friends. The prompt fixes these four; anything else lands in normal. */
const URGENCIES: [RegExp, Urgency][] = [
  [/^critical$/i, "critical"],
  [/^high(\s+priority)?$/i, "high"],
  [/^normal$/i, "normal"],
  [/^mentions$/i, "mentions"],
];

const ALSO_NOTED = /^also noted$/i;
/** `## News`, and the variants an editor drifts into ("News - 25 September"). */
const NEWS_SECTION = /^news\b/i;
const BULLET = /^\s{0,3}([-*+]|\d+[.)])\s+/;
/** A markdown horizontal rule and nothing else. */
const RULE_ONLY = /^\s*([-*_])(\s*\1){2,}\s*$/;

interface Block {
  /** The `##` this block sits under, verbatim. */
  section: string;
  /** The `###` this block sits under, or "" when the content is directly under the `##`. */
  heading: string;
  lines: string[];
}

/** Splits the report into `## / ###` regions, preserving order. */
function blocks(markdown: string): Block[] {
  const out: Block[] = [];
  let section = "";
  let heading = "";
  let lines: string[] = [];

  const flush = () => {
    if (lines.some((line) => line.trim() !== "")) out.push({ section, heading, lines });
    lines = [];
  };

  for (const line of markdown.split("\n")) {
    const h2 = /^##\s+(?!#)(.+?)\s*$/.exec(line);
    const h3 = /^###\s+(?!#)(.+?)\s*$/.exec(line);
    if (h2) {
      flush();
      section = h2[1];
      heading = "";
      continue;
    }
    if (h3) {
      flush();
      heading = h3[1];
      continue;
    }
    lines.push(line);
  }
  flush();
  return out;
}

/** Every `##` heading, empty or not: `blocks` drops a section with no content, which is not a drifted one. */
function sectionHeadings(markdown: string): string[] {
  return [...markdown.matchAll(/^##\s+(?!#)(.+?)\s*$/gm)].map((match) => match[1]);
}

/**
 * One entry per bullet or per paragraph, which is the granularity the prompt anchors refs at.
 * Indented continuation lines stay with the bullet that owns them.
 */
function entries(lines: string[]): ReportEntry[] {
  const chunks: string[][] = [];
  let current: string[] = [];

  const push = () => {
    if (current.some((line) => line.trim() !== "")) chunks.push(current);
    current = [];
  };

  for (const line of lines) {
    if (line.trim() === "") {
      push();
      continue;
    }
    // A new top-level bullet ends the previous entry; an indented one is a continuation.
    if (BULLET.test(line) && !/^\s{4,}/.test(line) && current.length > 0) push();
    current.push(line);
  }
  push();

  return chunks
    .map((chunk) => {
      const raw = chunk.join("\n").trim();
      const refIds = [
        ...new Set(
          [...raw.matchAll(REFS)].flatMap((match) =>
            match[1].split(",").map((id) => id.trim()).filter(Boolean),
          ),
        ),
      ];
      // The refs comment is metadata, not prose: it is stripped here so the dashboard renders an
      // entry and its "More on this" affordance separately rather than parsing HTML comments.
      const md = raw.replace(REFS, "").replace(/[ \t]+$/gm, "").trim();
      return { md, refIds };
    })
    // Phase 6 joins the two sections with a `---` rule, which otherwise arrives as a content-free
    // entry at the end of Section 2.
    .filter((entry) => entry.md !== "" && !RULE_ONLY.test(entry.md));
}

/** The group a `###` heading of Section 2 stands for. */
export function urgencyFor(heading: string): Urgency {
  for (const [pattern, urgency] of URGENCIES) {
    if (pattern.test(heading.trim())) return urgency;
  }
  return "normal";
}

/**
 * Parses a resolved report - the string Phase 6 writes to `daily_reports.full_report`, after
 * `resolveReportRefs` has dropped ids that point at nothing.
 *
 * Returns null when either section heading is missing, which is the signal that the prompt and
 * this parser have drifted apart. A heading with nothing under it is not missing: that is a light day.
 */
export function parseReport(fullReport: string, date: string): ReportJson | null {
  const markdown = fullReport.replace(SYSTEM_BLOCK, "");

  const parsed = blocks(markdown);
  // Judged on the headings, not on the blocks: a day with no newsletter items leaves Section 1 as a
  // bare heading, and reading that as drift lost the whole structured report (2026-10-19).
  const headings = sectionHeadings(markdown);
  const hasPersonal = headings.some((section) => /personal action center/i.test(section));
  const hasIntel = headings.some((section) => /intelligence briefing/i.test(section));
  if (!hasPersonal || !hasIntel) return null;

  const personal = new Map<Urgency, ReportEntry[]>();
  const news = new Map<string, ReportEntry[]>();
  const intel = new Map<string, ReportEntry[]>();
  const alsoNoted: ReportEntry[] = [];

  for (const block of parsed) {
    const items = entries(block.lines);
    if (items.length === 0) continue;

    // Before the Also-noted check: that heading belongs to Section 1, and a News group that
    // happened to carry the same words is still news.
    if (NEWS_SECTION.test(block.section.trim())) {
      const group = block.heading || "News";
      news.set(group, [...(news.get(group) ?? []), ...items]);
      continue;
    }

    if (ALSO_NOTED.test(block.heading)) {
      alsoNoted.push(...items);
      continue;
    }

    if (/personal action center/i.test(block.section)) {
      const urgency = urgencyFor(block.heading);
      personal.set(urgency, [...(personal.get(urgency) ?? []), ...items]);
      continue;
    }

    if (/intelligence briefing/i.test(block.section)) {
      // Content directly under the `##`, before any domain heading, is still Section 1 content;
      // dropping it would lose a lead paragraph silently.
      const domain = block.heading || "Briefing";
      intel.set(domain, [...(intel.get(domain) ?? []), ...items]);
    }
  }

  // Fixed order, so the dashboard never has to sort by urgency itself.
  const ORDER: Urgency[] = ["critical", "high", "normal", "mentions"];

  return {
    version: REPORT_JSON_VERSION,
    date,
    personal: ORDER.filter((urgency) => personal.has(urgency)).map((urgency) => ({
      urgency,
      entries: personal.get(urgency)!,
    })),
    news: [...news.entries()].map(([group, list]) => ({ group, entries: list })),
    intel: [...intel.entries()].map(([domain, list]) => ({ domain, entries: list })),
    alsoNoted,
  };
}
