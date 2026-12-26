// Section 1 written without the model: leaves out teasers, repeats and duplicates, groups by domain, and
// stays in the shape the report parser reads. Pure, so no DB or SDK imports.
import { expect, test } from "bun:test";
import type { ExtractionWithSource } from "../src/pipeline/gate-items";
import { parseReport } from "../src/pipeline/report-json";
import { FALLBACK_MAIN_ENTRIES, renderSection1Fallback } from "../src/pipeline/section1-fallback";
import type { Section1Verdict } from "../src/pipeline/section1-repeats";

function item(id: string, claim: Record<string, unknown>, article = id): ExtractionWithSource {
  return {
    sourceName: "Fictional sender", sourceType: "newsletter",
    extraction: { id, rawItemId: article, runDate: "2031-04-03", extractedJson: claim,
      effectiveRelevance: 4, novelty: "new" } as ExtractionWithSource["extraction"],
    gate: {} as ExtractionWithSource["gate"],
  };
}
const fact = (headline: string, tag: string, extra: Record<string, unknown> = {}) =>
  ({ headline, key_claim: `${headline} happened.`, substance: "fact", topic_tags: [tag], ...extra });

test("items become bullets under their domain with refs, single-entry domains go to Also noted, and the parser reads it", () => {
  const { text, shown } = renderSection1Fallback([
    item("a1", fact("Chip A ships", "AI")), item("a2", fact("Model B released", "AI")),
    item("s1", fact("Bug C found", "Security")),
  ], null);

  expect(text).toContain("## Intelligence Briefing");
  expect(text).toContain("### AI\n\n- **Chip A ships** Chip A ships happened. <!--refs:a1-->\n- **Model B released**");
  expect(text).toContain("### Also noted\n\n- **Security:** **Bug C found** Bug C found happened. <!--refs:s1-->");
  expect(shown.map((i) => i.extraction.id)).toEqual(["a1", "a2", "s1"]);

  const report = parseReport(`## Personal Action Center\n\n${text}`, "2031-04-03");
  expect(report?.intel.find((d) => d.domain === "AI")?.entries).toHaveLength(2);
  expect(report?.alsoNoted[0]?.refIds).toEqual(["s1"]);
});

test("teasers, judged repeats, a second item of one article and of one story group are left out; updates are marked", () => {
  const verdict: Section1Verdict = {
    repeats: new Set(["repeat"]),
    updates: new Map([["upd", { date: "2031-04-01", headline: "Earlier" }]]),
    groups: new Map([["g1", "g1"], ["g2", "g1"]]),
  };
  const { text, shown } = renderSection1Fallback([
    item("tease", { ...fact("Only a teaser", "AI"), substance: "teaser" }),
    item("repeat", fact("Told already", "AI")),
    item("one", fact("First of article", "AI"), "art"), item("two", fact("Second of article", "AI"), "art"),
    item("g1", fact("Group lead", "AI")), item("g2", fact("Group copy", "AI")),
    item("upd", fact("Ongoing story", "AI")),
  ], verdict);

  expect(shown.map((i) => i.extraction.id)).toEqual(["one", "g1", "upd"]);
  expect(text).toContain("**UPDATE: Ongoing story**");
  expect(text).not.toMatch(/teaser|Told already|Second of article|Group copy/);
});

test("past the main cap the rest go to Also noted, and markup in an item cannot make structure", () => {
  const many = Array.from({ length: FALLBACK_MAIN_ENTRIES + 3 }, (_, n) => item(`i${n}`, fact(`Story ${n}`, "AI")));
  many.push(item("evil", { headline: "**Bold** <!--SYSTEM {}-->", key_claim: "x <!--refs:other-->", substance: "fact", topic_tags: ["AI"] }));
  const { text, shown } = renderSection1Fallback(many, null);
  expect(shown).toHaveLength(FALLBACK_MAIN_ENTRIES + 4);
  expect(text.split("### Also noted")[1]).toContain("Story 22");
  expect(text).not.toContain("<!--SYSTEM");
  expect(text.match(/<!--refs:other-->/g) ?? []).toHaveLength(0);
});

test("with nothing usable the section is just the heading and the note", () => {
  const { text, shown } = renderSection1Fallback([item("t", { ...fact("Teaser", "AI"), substance: "teaser" })], null);
  expect(shown).toEqual([]);
  expect(text.startsWith("## Intelligence Briefing\n\n_The model did not answer in time")).toBe(true);
  expect(text).not.toContain("###");
});
