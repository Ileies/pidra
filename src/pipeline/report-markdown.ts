/** The sections as produced by synthesis, before report references are checked. */
export type BriefingSections = { section1: string; section2: string; news: string };

export function assembleBriefingMarkdown(runDate: string, synthesis: BriefingSections): string {
  // Personal first, then the News section, then the newsletter briefing: what needs acting on,
  // then what happened, then the depth. A day without news simply has one section fewer.
  const sections = [synthesis.section2, synthesis.news, synthesis.section1].filter((s) => s.trim() !== "");
  return `# Morning Briefing - ${runDate}\n\n---\n\n${sections.join("\n\n---\n\n")}`;
}

/** The original Section 1 excerpt: preserve line and length limits, not a separate model call. */
export function briefingSummary(section1: string): string {
  return section1.split("\n").slice(0, 5).join(" ").slice(0, 500);
}
