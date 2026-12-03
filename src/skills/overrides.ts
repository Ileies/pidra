import { HttpError } from "../util/errors";
import { and, eq } from "drizzle-orm";
import { disabledSkills, enabledSkills } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";
import { getSkill, listSkills, type Skill } from "./loader";

// Per-account on/off switches for skills (/skills page). Two tables: `disabled_skills` (row = off,
// for default-on skills) and `enabled_skills` (row = on, for `default_enabled: false` skills).
// `executeSkill` reads `getEffectiveSkill`.
export class SkillToggleError extends HttpError {}

/** The code-defined skill plus whether it is switched on, per its default and the owner's toggle on /skills. */
export type EffectiveSkill = Pick<Skill, "name" | "description" | "risk_level" | "parameters"> & {
  enabled: boolean;
  /** What `enabled` is before the owner touches the switch. */
  default_enabled: boolean;
};

function isOffByDefault(skill: Skill): boolean {
  return skill.default_enabled === false;
}

function withEnabled(skill: Skill, enabled: boolean): EffectiveSkill {
  return {
    name: skill.name,
    description: skill.description,
    risk_level: skill.risk_level,
    parameters: skill.parameters,
    enabled,
    default_enabled: !isOffByDefault(skill),
  };
}

export async function listEffectiveSkills(user: TenantId): Promise<EffectiveSkill[]> {
  const [disabledRows, enabledRows] = await withPipelineUser(user, async (tx) => [
    await tx.select({ skillName: disabledSkills.skillName }).from(disabledSkills).where(eq(disabledSkills.userId, user)),
    await tx.select({ skillName: enabledSkills.skillName }).from(enabledSkills).where(eq(enabledSkills.userId, user)),
  ]);
  const disabled = new Set(disabledRows.map((row) => row.skillName));
  const optedIn = new Set(enabledRows.map((row) => row.skillName));
  return listSkills().map((skill) =>
    withEnabled(skill, isOffByDefault(skill) ? optedIn.has(skill.name) : !disabled.has(skill.name)),
  );
}

export async function getEffectiveSkill(user: TenantId, name: string): Promise<EffectiveSkill | null> {
  const skill = getSkill(name);
  if (!skill) return null;
  if (isOffByDefault(skill)) {
    const [row] = await withPipelineUser(user, (tx) => tx.select().from(enabledSkills)
      .where(and(eq(enabledSkills.userId, user), eq(enabledSkills.skillName, name))).limit(1));
    return withEnabled(skill, !!row);
  }
  const [row] = await withPipelineUser(user, (tx) => tx.select().from(disabledSkills)
    .where(and(eq(disabledSkills.userId, user), eq(disabledSkills.skillName, name))).limit(1));
  return withEnabled(skill, !row);
}

export async function setSkillEnabled(user: TenantId, skillName: string, enabled: boolean): Promise<EffectiveSkill> {
  const skill = getSkill(skillName);
  if (!skill) throw new SkillToggleError(`Unknown skill: ${skillName}`);

  if (isOffByDefault(skill)) {
    if (enabled) {
      await withPipelineUser(user, (tx) => tx.insert(enabledSkills).values({ userId: user, skillName })
        .onConflictDoNothing({ target: [enabledSkills.userId, enabledSkills.skillName] }));
    } else {
      await withPipelineUser(user, (tx) => tx.delete(enabledSkills)
        .where(and(eq(enabledSkills.userId, user), eq(enabledSkills.skillName, skillName))));
    }
  } else if (enabled) {
    await withPipelineUser(user, (tx) => tx.delete(disabledSkills)
      .where(and(eq(disabledSkills.userId, user), eq(disabledSkills.skillName, skillName))));
  } else {
    await withPipelineUser(user, (tx) => tx.insert(disabledSkills).values({ userId: user, skillName })
      .onConflictDoNothing({ target: [disabledSkills.userId, disabledSkills.skillName] }));
  }

  return withEnabled(skill, enabled);
}
