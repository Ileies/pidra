// The fixture may cite only exact ids this account actually supplied to that synthesis section.
// Never look up an unknown id, ask another account, or log a proposed foreign reference.
const REFS = /<!--refs:([^>]*)-->/g;
const SYSTEM = /<!--SYSTEM[\s\S]*?-->/g;

export function filterPrivateBriefingRefs(markdown: string, offeredIds: readonly string[]) {
  const canonical = new Map(offeredIds.map((id) => [id.toLowerCase(), id]));
  const includedIds = new Set<string>();
  const text = markdown.replace(SYSTEM, "").replace(REFS, (_block, content: string) => {
    const refs = new Set<string>();
    for (const raw of content.split(",")) {
      const id = canonical.get(raw.trim().toLowerCase());
      if (id) { refs.add(id); includedIds.add(id); }
    }
    return refs.size ? `<!--refs:${[...refs].join(",")}-->` : "";
  });
  return { text, includedIds: [...includedIds] };
}
