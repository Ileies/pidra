// Account-scoped reads and writes of `prompt_versions`, the override layer over the code prompts.
import { and, desc, eq } from "drizzle-orm";
import { promptVersions } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";
import { HttpError } from "../util/errors";

/** The newest stored version number of `section` for `user`, 0 when none exists. */
export async function latestPromptVersion(user: TenantId, section: string): Promise<number> {
  const [latest] = await withPipelineUser(user, (tx) => tx
    .select({ version: promptVersions.version })
    .from(promptVersions)
    .where(and(eq(promptVersions.userId, user), eq(promptVersions.section, section)))
    .orderBy(desc(promptVersions.version))
    .limit(1));
  return latest?.version ?? 0;
}

/** Every section's active override of `user`. */
export async function listActivePromptRows(user: TenantId) {
  return withPipelineUser(user, (tx) => tx
    .select({ section: promptVersions.section, version: promptVersions.version, promptText: promptVersions.promptText })
    .from(promptVersions)
    .where(and(eq(promptVersions.userId, user), eq(promptVersions.active, true))));
}

/** The active override of one section of `user`, or null when the code baseline applies. */
export async function findActivePromptRow(user: TenantId, section: string) {
  const [row] = await withPipelineUser(user, (tx) => tx
    .select({ version: promptVersions.version, promptText: promptVersions.promptText })
    .from(promptVersions)
    .where(and(eq(promptVersions.userId, user), eq(promptVersions.section, section), eq(promptVersions.active, true)))
    .limit(1));
  return row ?? null;
}

/** Stores a new inactive version of `section`; nothing changes until someone approves it. */
export async function createPromptVersion(user: TenantId, input: { section: string; promptText: string; changeSummary?: string | null }) {
  return withPipelineUser(user, async (tx) => {
    const [latest] = await tx
      .select({ version: promptVersions.version })
      .from(promptVersions)
      .where(and(eq(promptVersions.userId, user), eq(promptVersions.section, input.section)))
      .orderBy(desc(promptVersions.version))
      .limit(1);

    const [row] = await tx
      .insert(promptVersions)
      .values({
        userId: user,
        section: input.section,
        promptText: input.promptText,
        changeSummary: input.changeSummary ?? null,
        version: (latest?.version ?? 0) + 1,
        active: false,
      })
      .returning();
    return row;
  });
}

export async function approvePromptVersion(user: TenantId, id: string): Promise<{ section: string; version: number }> {
  // One transaction: a failure between the two writes must not leave the section with no active version.
  return withPipelineUser(user, async (tx) => {
    const [target] = await tx.select().from(promptVersions)
      .where(and(eq(promptVersions.userId, user), eq(promptVersions.id, id))).limit(1);
    if (!target) throw new HttpError("Not found", 404);

    await tx.update(promptVersions).set({ active: false })
      .where(and(eq(promptVersions.userId, user), eq(promptVersions.section, target.section)));
    await tx.update(promptVersions).set({ active: true, approvedAt: new Date().toISOString() })
      .where(and(eq(promptVersions.userId, user), eq(promptVersions.id, id)));

    return { section: target.section, version: target.version };
  });
}
