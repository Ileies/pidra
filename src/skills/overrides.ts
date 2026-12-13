import { HttpError } from "../util/errors";
import { and, eq } from "drizzle-orm";
import { disabledSkills } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";
import { getSkill, listSkills, type Skill } from "./loader";

// Per-account on/off switches for skills (/skills page). Every skill is on until the account switches
// it off: a `disabled_skills` row means off. `executeSkill` reads `getEffectiveSkill`.
export class SkillToggleError extends HttpError {}

/** The code-defined skill plus whether it is switched on, per the account's toggle on /skills. */
export type EffectiveSkill = Pick<Skill, "name" | "description" | "risk_level" | "parameters"> & {
  enabled: boolean;
};

function withEnabled(skill: Skill, enabled: boolean): EffectiveSkill {
  return {
    name: skill.name,
    description: skill.description,
    risk_level: skill.risk_level,
    parameters: skill.parameters,
    enabled,
  };
}

export async function listEffectiveSkills(user: TenantId): Promise<EffectiveSkill[]> {
  const rows = await withPipelineUser(user, (tx) =>
    tx.select({ skillName: disabledSkills.skillName }).from(disabledSkills).where(eq(disabledSkills.userId, user)));
  const disabled = new Set(rows.map((row) => row.skillName));
  return listSkills().map((skill) => withEnabled(skill, !disabled.has(skill.name)));
}

export async function getEffectiveSkill(user: TenantId, name: string): Promise<EffectiveSkill | null> {
  const skill = getSkill(name);
  if (!skill) return null;
  const [row] = await withPipelineUser(user, (tx) => tx.select().from(disabledSkills)
    .where(and(eq(disabledSkills.userId, user), eq(disabledSkills.skillName, name))).limit(1));
  return withEnabled(skill, !row);
}

export async function setSkillEnabled(user: TenantId, skillName: string, enabled: boolean): Promise<EffectiveSkill> {
  const skill = getSkill(skillName);
  if (!skill) throw new SkillToggleError(`Unknown skill: ${skillName}`);

  if (enabled) {
    await withPipelineUser(user, (tx) => tx.delete(disabledSkills)
      .where(and(eq(disabledSkills.userId, user), eq(disabledSkills.skillName, skillName))));
  } else {
    await withPipelineUser(user, (tx) => tx.insert(disabledSkills).values({ userId: user, skillName })
      .onConflictDoNothing({ target: [disabledSkills.userId, disabledSkills.skillName] }));
  }

  return withEnabled(skill, enabled);
}
