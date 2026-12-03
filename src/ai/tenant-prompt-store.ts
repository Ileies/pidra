// Existing revisions are private. The caller must supply a separately reviewed neutral default.
import { and, eq } from "drizzle-orm";
import { promptVersions } from "../db/schema";
import { type TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import type { PromptSection } from "./prompt-catalog";

type ResolvedPrompt = {
  section: PromptSection;
  text: string;
  source: "owner_override" | "neutral_default";
  version: number | null;
};

/**
 * Does not consult the singleton effective-prompt reader or default to a different tenant.
 * This is a private read pilot, not yet integrated with prompt approval or the live pipeline.
 */
export async function resolveTenantPrompt(user: TenantId, section: PromptSection, neutralDefault: string): Promise<ResolvedPrompt> {
  const [row] = await withPipelineUser(user, (tx) => tx.select({
    text: promptVersions.promptText, version: promptVersions.version,
  }).from(promptVersions).where(and(
    eq(promptVersions.userId, user), eq(promptVersions.section, section), eq(promptVersions.active, true),
  )).limit(1));
  if (row) return { section, text: row.text, version: row.version, source: "owner_override" };
  if (!neutralDefault.trim()) throw new Error("A reviewed neutral prompt is required");
  return { section, text: neutralDefault, version: null, source: "neutral_default" };
}
