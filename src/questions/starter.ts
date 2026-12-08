/**
 * The first questions a new account is asked, so the assistant learns what to put in the briefing
 * before any mail has taught it. Ordinary `context` questions in the same queue: answering one makes
 * the assistant act on it (`process-answer.ts`), and reconcile tidies them like any other. Seeded on
 * request from the dashboard's welcome page (`POST /api/onboarding/starter-questions`), never by a job.
 */
import { eq } from "drizzle-orm";
import { questionEvents, questions } from "../db/schema";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { utcDay } from "../util/time";
import { eventRow } from "./events";

export const STARTER_QUESTIONS = [
  "Which city and country do you live in?",
  "Which topic should the news follow most closely for you, and which other fields interest you?",
  "Which people, projects or deadlines should the briefing always treat as important?",
  "Is there anything the briefing should leave out or keep short?",
] as const;

const normalise = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Adds the starter questions the account does not already have (in any status: a dismissed or
 * answered one is not asked again), so a second tap, or a tap after the assistant asked the same,
 * adds nothing. Returns how many were added.
 */
export async function seedStarterQuestions(user: TenantId): Promise<{ added: number; total: number }> {
  const today = utcDay();
  return withPipelineUser(user, async (tx) => {
    const known = new Set((await tx.select({ question: questions.question }).from(questions).where(eq(questions.userId, user))).map((q) => normalise(q.question)));
    const missing = STARTER_QUESTIONS.filter((text) => !known.has(normalise(text)));
    for (const text of missing) {
      const [row] = await tx.insert(questions)
        .values({ userId: user, kind: "context", question: text, sources: [], firstAsked: today, lastAsked: today })
        .returning({ id: questions.id });
      await tx.insert(questionEvents).values(eventRow(user, row!.id, "asked", "Starter question for a new account", { by: "onboarding" }));
    }
    return { added: missing.length, total: STARTER_QUESTIONS.length };
  });
}
