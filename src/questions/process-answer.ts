/**
 * Acts on an answered question by running one chat turn on the `questions` surface (src/ai/surfaces.ts),
 * so every change is an ordinary gated, audited skill call. Writes the result to
 * `questions.answer_status/answer_outcome/answer_conversation_id`. A question raised in a chat
 * (`create_question`) is acted on in that same conversation, so a follow-up question the turn asks
 * continues the thread too. `review` questions are skipped: `absorbReviewAnswers` turns those into notes.
 */
import { errMessage } from "../util/text";
import { sendMessage } from "../ai/chat";
import type { TurnContextInput } from "../ai/chat/context";
import type { TurnOptions } from "../ai/chat/turn";
import { answerMessage } from "./answer-brief";
import type { TenantId } from "../db/tenant-id";
import { askedFrom, getAnsweredQuestion, setAnswerOutcome, type Question } from "./store";

export const ANSWER_CONTEXT: TurnContextInput = { route: "/questions", surface: "questions" };
/** Nobody waits for this turn, and one sentence can hold several facts: it gets more thought and more look-ups than a chat reply. */
export const ANSWER_TURN: TurnOptions = { reasoningEffort: "medium", maxOutputTokens: 16_000, maxToolRounds: 14 };

/** Never throws; safe to fire and forget. Outcome or failure lands on the question. A bridge that dies mid-turn leaves `answer_status = running`, and /questions/closed offers a rerun. */
export async function processAnswer(user: TenantId, id: string): Promise<void> {
  let question: Question;
  try {
    question = await getAnsweredQuestion(user, id);
  } catch (err) {
    console.error(`[questions] Not processing ${id}:`, err);
    return;
  }
  if (question.kind === "review") return;

  await setAnswerOutcome(user, id, "running", null);
  try {
    const { reason, conversationId } = await askedFrom(user, id);
    const turn = await sendMessage(user, await answerMessage(user, question, reason), conversationId ?? undefined, ANSWER_CONTEXT, "question", ANSWER_TURN);
    const changed = turn.toolCalls.filter((c) => c.status === "executed").length;
    const outcome = turn.reply || (changed > 0 ? `${changed} change(s) made.` : "Nothing needed changing.");
    await setAnswerOutcome(user, id, "done", outcome, turn.conversationId);
  } catch (err) {
    const message = errMessage(err);
    console.error(`[questions] Acting on the answer to ${id} failed:`, err);
    await setAnswerOutcome(user, id, "failed", message);
  }
}
