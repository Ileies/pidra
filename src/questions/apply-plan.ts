import { and, eq } from "drizzle-orm";
import { questionEvents, questions, type QuestionRevision, type QuestionSource } from "../db/schema";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { eventRow } from "./events";
import type { Candidate, QuestionKind } from "./store";

/** What the reconcile call decided, already checked against the queue (`reconcile.ts`). */
export interface QueuePlan {
  rewrites: { id: string; question: string; reason: string }[];
  resolves: { id: string; reason: string }[];
  merges: { id: string; into: string; reason: string }[];
  attaches: { candidate: Candidate; to: string }[];
  created: { kind: QuestionKind; question: string; candidates: Candidate[] }[];
  dropped: { candidate: Candidate; reason: string }[];
}

function revision(question: string, reason: string | null): QuestionRevision {
  return { question, at: new Date().toISOString(), by: "model", reason };
}

function sourcesOf(candidates: Candidate[]): QuestionSource[] {
  return candidates.flatMap((c) => (c.source ? [c.source] : []));
}

/**
 * Applies a plan for one account in one transaction (the pipeline's writer of `questions`; the
 * reader's is store.ts). Its events are written in the same unit, since the questions they point at
 * are not committed yet.
 * Returns the ids of open questions that took one of this run's candidates (what Section 2 waits
 * for). Every write is guarded on `status = 'open'`, so a question answered meanwhile is untouched.
 */
export async function applyPlan(user: TenantId, plan: QueuePlan, today: string): Promise<string[]> {
  return withPipelineUser(user, async (tx) => {
    const open = new Map(
      (await tx.select().from(questions).where(and(eq(questions.userId, user), eq(questions.status, "open")))).map((q) => [q.id, q]),
    );
    const now = new Date().toISOString();
    const touched = new Set<string>();
    const stillOpen = (id: string) => and(eq(questions.userId, user), eq(questions.id, id), eq(questions.status, "open"));
    const log = (id: string, event: string, reason: string | null, detail?: Record<string, unknown>) =>
      tx.insert(questionEvents).values(eventRow(user, id, event, reason, detail));

    for (const r of plan.rewrites) {
      const row = open.get(r.id);
      if (!row || row.question === r.question) continue;
      row.history = [...row.history, revision(row.question, r.reason)];
      row.question = r.question;
      await tx.update(questions).set({ question: row.question, history: row.history, updatedAt: now }).where(stillOpen(r.id));
      await log(r.id, "rewritten", r.reason);
    }

    for (const r of plan.resolves) {
      if (!open.has(r.id)) continue;
      await tx.update(questions).set({ status: "resolved", statusDetail: r.reason, updatedAt: now }).where(stillOpen(r.id));
      await log(r.id, "resolved", r.reason);
      open.delete(r.id);
    }

    for (const m of plan.merges) {
      const row = open.get(m.id);
      const target = open.get(m.into);
      if (!row || !target) continue;
      // The target inherits the mails and the count, so "asked 4 times" stays true after a merge.
      target.sources = [...target.sources, ...row.sources];
      target.timesAsked += row.timesAsked;
      target.firstAsked = row.firstAsked < target.firstAsked ? row.firstAsked : target.firstAsked;
      await tx
        .update(questions)
        .set({ sources: target.sources, timesAsked: target.timesAsked, firstAsked: target.firstAsked, updatedAt: now })
        .where(stillOpen(target.id));
      await tx
        .update(questions)
        .set({ status: "merged", mergedInto: target.id, statusDetail: m.reason, updatedAt: now })
        .where(stillOpen(m.id));
      await log(m.id, "merged", m.reason, { merged_into: target.id });
      open.delete(m.id);
    }

    // Grouped, so a question two candidates attach to is asked "once more", not twice more.
    const attachments = new Map<string, Candidate[]>();
    for (const a of plan.attaches) attachments.set(a.to, [...(attachments.get(a.to) ?? []), a.candidate]);
    for (const [id, candidates] of attachments) {
      const row = open.get(id);
      if (!row) continue;
      await tx
        .update(questions)
        .set({
          sources: [...row.sources, ...sourcesOf(candidates)],
          timesAsked: row.lastAsked === today ? row.timesAsked : row.timesAsked + 1,
          lastAsked: today,
          updatedAt: now,
        })
        .where(stillOpen(id));
      await log(id, "reasked", null, { candidates: candidates.length });
      touched.add(id);
    }

    for (const c of plan.created) {
      const [row] = await tx
        .insert(questions)
        .values({ userId: user, kind: c.kind, question: c.question, sources: sourcesOf(c.candidates), firstAsked: today, lastAsked: today })
        .returning({ id: questions.id });
      await log(row!.id, "asked", c.candidates.flatMap((x) => (x.why ? [x.why] : [])).join(" | ") || null);
      touched.add(row!.id);
    }

    // Kept, not skipped: "the assistant decided not to ask this" is itself worth being able to see.
    for (const d of plan.dropped) {
      const [row] = await tx
        .insert(questions)
        .values({
          userId: user,
          kind: d.candidate.kind,
          question: d.candidate.question,
          status: "resolved",
          statusDetail: d.reason,
          sources: sourcesOf([d.candidate]),
          firstAsked: today,
          lastAsked: today,
        })
        .returning({ id: questions.id });
      await log(row!.id, "dropped", d.reason);
    }

    return [...touched];
  });
}
