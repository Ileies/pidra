// Existing revisions are private. The caller must supply a separately reviewed neutral default.
import { type TenantId } from "../db/tenant-id";
import type { PromptSection } from "./prompt-catalog";
import { findActivePromptRow } from "./prompt-store";

type ResolvedPrompt = {
  section: PromptSection;
  text: string;
  source: "owner_override" | "neutral_default";
  version: number | null;
};

/**
 * Does not fall back to the code baseline (reader-specific text) or to a different tenant: the
 * account's own active override, else the supplied neutral default. Used by the tenant extraction
 * pilot; the owner pipeline resolves through `activePrompt`, over the same stored rows.
 */
export async function resolveTenantPrompt(user: TenantId, section: PromptSection, neutralDefault: string): Promise<ResolvedPrompt> {
  const row = await findActivePromptRow(user, section);
  if (row) return { section, text: row.promptText, version: row.version, source: "owner_override" };
  if (!neutralDefault.trim()) throw new Error("A reviewed neutral prompt is required");
  return { section, text: neutralDefault, version: null, source: "neutral_default" };
}
