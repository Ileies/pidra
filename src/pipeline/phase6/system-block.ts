// Applies the machine-readable `<!--SYSTEM {json}-->` block each synthesis section appends (Section 1:
// topic updates, skill suggestions; Section 2: new contacts, notes). Called by
// `phase6-memory.ts`. The block is model output and untrusted: invalid entries are skipped, never
// fatal. Writes `active_topics`, `contacts`, notes and `skill_executions`.
import { isUuid } from "../../util/ids";
import { errMessage } from "../../util/text";
import { activeTopics, contacts } from "../../db";
import type { TenantId } from "../../db/tenant-id";
import { withPipelineUser } from "../../db/tenant";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createNote } from "../../notes/store";
import { ownerUserId } from "../../db/owner";
import { validateNewContacts } from "../contact-suggestions";
import { processSkillSuggestions } from "./skill-suggestions";
import { TOPIC_ACTIVE_CAP, isMoreValuable, normalizeTopicImportance, rankTopicImportance, weakestActiveTopic } from "../topic-lifecycle";

/** What synthesis may put in a section's `<!--SYSTEM-->` block. Model output: every field is checked before use. */
export interface TopicUpdate {
  id: string;
  status: "active" | "resolved";
  new_summary: string;
  resolution_evidence?: string;
  importance?: string;
}

interface NewTopic {
  headline: string;
  domain: string;
  summary: string;
  importance?: string;
}

export interface Section1System {
  updated_topics?: Partial<TopicUpdate>[];
  new_topics?: NewTopic[];
  skill_suggestions?: Parameters<typeof processSkillSuggestions>[1];
}

export interface Section2System {
  new_contacts?: unknown;
  notes_to_write?: { content: string; scope?: string }[];
}

/** Null when the block is absent, not valid JSON or not a JSON object. Takes the first block only. */
export function parseSystemBlock<T extends Section1System | Section2System>(text: string): T | null {
  const match = text.match(/<!--SYSTEM\s*([\s\S]*?)\s*-->/);
  if (!match) return null;
  try {
    const parsed: unknown = JSON.parse(match[1]);
    return isRecord(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The object entries of a block field; anything that is not a list (or not an object inside it) is dropped, never thrown on. */
function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/** A trimmed non-blank string, else null. */
function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Topic domains are English labels whatever the output language, so one subject never splits across two names. */
const DOMAIN_ALIASES: Record<string, string> = {
  ki: "AI", sicherheit: "Security", verteidigung: "Defense", energie: "Energy", wissenschaft: "Science",
  gesundheit: "Health", finanzen: "Finance", geopolitik: "Geopolitics", halbleiter: "Semiconductors",
};

export function canonicalDomain(domain: string): string {
  return DOMAIN_ALIASES[domain.toLowerCase()] ?? domain;
}

function isValidTopicUpdate(update: Partial<TopicUpdate>): update is TopicUpdate {
  if (!isUuid(update.id)) return false;
  if (update.status !== "active" && update.status !== "resolved") return false;
  if (typeof update.new_summary !== "string" || !update.new_summary.trim()) return false;
  if (update.status === "resolved" && (typeof update.resolution_evidence !== "string" || !update.resolution_evidence.trim())) return false;
  return true;
}

async function applyTopicUpdate(user: TenantId, update: TopicUpdate, runDate: string): Promise<void> {
  const patch: Record<string, unknown> = {
    runningSummary: update.new_summary.trim(),
    status: update.status,
    lastUpdated: runDate,
    updateCount: sql`CASE WHEN ${activeTopics.lastUpdated} < ${runDate} THEN COALESCE(${activeTopics.updateCount}, 0) + 1 ELSE ${activeTopics.updateCount} END`,
  };
  // Only touch importance when synthesis deliberately revised it; otherwise leave the existing rating.
  if (typeof update.importance === "string") patch.importance = normalizeTopicImportance(update.importance);
  await withPipelineUser(user, (tx) => tx.update(activeTopics)
    .set(patch)
    .where(and(eq(activeTopics.userId, user), eq(activeTopics.id, update.id), inArray(activeTopics.status, ["active", "dormant", "archived"]))));
}

export async function applySection1SystemBlock(user: TenantId, s1System: Section1System, runDate: string): Promise<void> {
  const updates = (records(s1System.updated_topics) as Partial<TopicUpdate>[]).filter(isValidTopicUpdate);
  const newTopics = records(s1System.new_topics).flatMap((entry) => {
    const headline = text(entry.headline);
    const domain = text(entry.domain);
    // `active_topics` requires both; a topic without them is skipped rather than failing the block.
    return headline && domain ? [{ headline, domain: canonicalDomain(domain), summary: text(entry.summary), importance: normalizeTopicImportance(entry.importance) }] : [];
  });
  const targetIds = updates.filter((u) => u.status === "active").map((u) => u.id);
  const statusById = new Map(
    targetIds.length
      ? (await withPipelineUser(user, (tx) => tx.select({ id: activeTopics.id, status: activeTopics.status })
          .from(activeTopics).where(and(eq(activeTopics.userId, user), inArray(activeTopics.id, targetIds))))).map((row) => [row.id, row.status])
      : [],
  );

  // Resolving or refreshing an already-active topic never changes the active count, so those
  // apply directly. A dormant/archived topic asking to go active is the same capacity question
  // as a brand-new topic, and is handled by the admission loop below alongside new_topics.
  const directUpdates = updates.filter((u) => u.status === "resolved" || statusById.get(u.id) === "active");
  for (const update of directUpdates) {
    await applyTopicUpdate(user, update, runDate);
  }
  const revivals = updates.filter((u) =>
    u.status === "active" && (statusById.get(u.id) === "dormant" || statusById.get(u.id) === "archived"));

  type Candidate = { importance: string; admit: () => Promise<void> };
  const candidates: Candidate[] = [
    ...newTopics.map((topic): Candidate => ({
      importance: topic.importance,
      admit: async () => {
        await withPipelineUser(user, (tx) => tx.insert(activeTopics).values({
          userId: user,
          headline: topic.headline,
          domain: topic.domain,
          runningSummary: topic.summary,
          firstSeen: runDate,
          lastUpdated: runDate,
          status: "active",
          updateCount: 1,
          importance: topic.importance,
        }).onConflictDoNothing());
      },
    })),
    ...revivals.map((update): Candidate => ({
      importance: normalizeTopicImportance(update.importance),
      admit: () => applyTopicUpdate(user, update, runDate),
    })),
  ].sort((a, b) => rankTopicImportance(b.importance) - rankTopicImportance(a.importance));

  if (candidates.length > 0) {
    const active = await withPipelineUser(user, (tx) => tx.select({
      id: activeTopics.id,
      importance: activeTopics.importance,
      updateCount: activeTopics.updateCount,
      lastUpdated: activeTopics.lastUpdated,
    }).from(activeTopics).where(and(eq(activeTopics.userId, user), eq(activeTopics.status, "active"))));

    for (const candidate of candidates) {
      if (active.length < TOPIC_ACTIVE_CAP) {
        await candidate.admit();
        active.push({ id: "", importance: candidate.importance, updateCount: 1, lastUpdated: runDate });
        continue;
      }
      const weakest = weakestActiveTopic(active);
      // Candidates are processed strongest-first, so a placeholder admitted earlier this same
      // batch can never be out-valued by a later one - only a pre-existing row is ever demoted.
      if (weakest && isMoreValuable(candidate.importance, weakest)) {
        await withPipelineUser(user, (tx) => tx.update(activeTopics).set({ status: "dormant" })
          .where(and(eq(activeTopics.userId, user), eq(activeTopics.id, weakest.id))));
        await candidate.admit();
        active.splice(active.indexOf(weakest), 1, { id: "", importance: candidate.importance, updateCount: 1, lastUpdated: runDate });
      }
    }
  }

  const suggestions = records(s1System.skill_suggestions).flatMap((entry) => {
    const skill = text(entry.skill);
    return skill ? [{ skill, reason: text(entry.reason) ?? "", parameters: isRecord(entry.parameters) ? entry.parameters : {} }] : [];
  });
  await processSkillSuggestions(user, suggestions, runDate, "report_section");
}

export async function applySection2SystemBlock(user: TenantId, s2System: Section2System): Promise<void> {
  const { contacts: newContacts, skipped } = validateNewContacts(s2System.new_contacts);
  if (skipped > 0) {
    console.warn(`[Phase 6] Skipped ${skipped} invalid new_contacts suggestion(s); identifier is required`);
  }
  for (const contact of newContacts) {
    await withPipelineUser(user, (tx) => tx.insert(contacts).values({
      userId: user,
      identifier: contact.identifier,
      name: contact.name,
      relationship: contact.relationship,
      priority: contact.priority ?? "normal",
    }).onConflictDoNothing());
  }

  for (const note of records(s2System.notes_to_write)) {
    // Through the store, so a pipeline-written note is editable and reversible like any other.
    // A malformed one is skipped rather than allowed to fail the step.
    try {
      await createNote(ownerUserId(), { content: note.content as string, scope: typeof note.scope === "string" ? note.scope : "global" }, { by: "system" });
    } catch (err) {
      console.warn(`[Phase 6] Skipped a note from the SYSTEM block: ${errMessage(err)}`);
    }
  }
}
