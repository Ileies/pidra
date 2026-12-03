// The locally scoped briefing controls never import an operation on the singleton mirror.
import type { MirroredReport } from "#lib/mirror/types.js";
import type { ArchiveDay, MirroredExtraction } from "#lib/offline/repo.js";
import { profileRequest, profileRows } from "#lib/offline/profile-runtime.js";

export async function profileArchive(): Promise<ArchiveDay[]> {
  const rows = await profileRows<MirroredReport>("reports");
  return rows
    .map((row) => ({
      date: row.date,
      summary: (row.report?.shortSummary ?? "").replace(/[#*_`>]/g, "").replace(/\s+/g, " ").trim().slice(0, 120) || null,
      itemsIncluded: row.report?.itemsIncluded ?? null,
    }))
    .sort((a, b) => b.date.localeCompare(a.date));
}

export async function profileExcerpts(ids: string[]): Promise<MirroredExtraction[]> {
  const byId = new Map((await profileRows<MirroredExtraction>("extractions")).map((row) => [row.id, row]));
  return [...new Set(ids.map((id) => id.toLowerCase()))].flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
}

export async function profileMissingExcerpts(ids: string[], signal: AbortSignal): Promise<MirroredExtraction[]> {
  const res = await profileRequest(`/api/extractions?ids=${encodeURIComponent(ids.join(","))}`, { signal });
  if (!res.ok) throw new Error("Could not load these items.");
  return ((await res.json()) as { items: MirroredExtraction[] }).items;
}

export async function profileRawContent(id: string, signal: AbortSignal): Promise<string | null> {
  const res = await profileRequest(`/api/extractions/${encodeURIComponent(id)}/raw`, { signal });
  if (!res.ok) throw new Error("Could not fetch the contents.");
  return ((await res.json()) as { rawContent: string | null }).rawContent;
}

export async function markProfileBriefingRead(date: string, signal: AbortSignal): Promise<void> {
  const res = await profileRequest(`/api/notifications/report-read/${date}`, { method: "POST", signal });
  if (!res.ok) throw new Error("Could not acknowledge the briefing.");
}
