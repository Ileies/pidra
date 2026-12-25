import type { TenantId } from "../../db/tenant-id";
import type { FunctionTool } from "../openai";
import { listEffectiveSkills, type EffectiveSkill } from "../../skills/overrides";
import { getSkill, WEB_SEARCH_SKILL } from "../../skills/loader";
import { loadPackage } from "../../usage/entitlements";
import { SURFACES, type Surface } from "../surfaces";

function toJsonSchema(skill: EffectiveSkill): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  for (const [name, param] of Object.entries(skill.parameters)) {
    properties[name] = { type: param.type, description: param.description ?? "" };
    if (param.required) required.push(name);
  }

  // `strict: false` below, so optional parameters can simply be omitted by the model.
  return { type: "object", properties, required, additionalProperties: false };
}

/**
 * Only this surface's skills, so the model cannot announce an edit it is not allowed to make.
 * Goes through the effective-skill layer so a skill disabled from /skills is never offered, and
 * leaves out web search for a package without it (`executeSkill` refuses it either way).
 */
export async function skillTools(user: TenantId, surface: Surface): Promise<FunctionTool[]> {
  const allowed = new Set(SURFACES[surface].skills);
  const [skills, { webSearch }] = await Promise.all([listEffectiveSkills(user), loadPackage(user)]);
  return skills
    .filter((skill) => allowed.has(skill.name) && skill.enabled && (webSearch || skill.name !== WEB_SEARCH_SKILL))
    .map((skill) => ({
      type: "function" as const,
      name: skill.name,
      description: `${skill.description} (risk: ${skill.risk_level})`,
      parameters: toJsonSchema(skill),
      strict: false,
    }));
}

/**
 * Which stores a skill call wrote, so the dashboard knows whether the page it is on went stale.
 * Returned as `touched` in the chat events; read from the skill's own `touches` declaration.
 */
export function skillTouches(name: string): string[] {
  return getSkill(name)?.touches ?? [];
}
