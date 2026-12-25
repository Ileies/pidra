import { Hono } from "hono";
import { HttpError } from "../../util/errors";
import type { TenantId } from "../../db/tenant-id";
import { answerQuestion, dismissQuestion, getAnsweredQuestion, reopenQuestion, setAnswerOutcome, type Question } from "../../questions/store";
import { processAnswer } from "../../questions/process-answer";
import { assertAgentTurn, withAgentTurn } from "../../usage/account-budget";
import { errMessage } from "../../util/text";
import { bridgeUser } from "../account";
import { bodyOf, uuidParam } from "../http";

export const questions = new Hono();

const RUNNING_FRESH_MS = 15 * 60_000;

/**
 * Acts on a stored answer as one assistant turn of the account; never throws. A refused turn (daily limits, no
 * assistant in the package) keeps the answer and marks it `failed`, which is what offers "Run again" on
 * /questions/closed. `review` answers start no turn and use no message.
 */
async function actOnAnswer(user: TenantId, question: Question): Promise<void> {
  if (question.kind === "review") return;
  try {
    await withAgentTurn(user, () => processAnswer(user, question.id));
  } catch (err) {
    console.error(`[questions] Not acting on the answer to ${question.id}:`, errMessage(err));
    await setAnswerOutcome(user, question.id, "failed", `Not run: ${errMessage(err)}`).catch(() => {});
  }
}

// One question at a time from /questions: answer, dismiss, reopen. `src/questions/store.ts` is the
// only writer of the queue; the dashboard only proxies.
questions.post("/api/questions/:id/:op", uuidParam(), async (c) => {
  const id = c.req.param("id");
  const op = c.req.param("op");
  const user = bridgeUser(c);

  if (op === "answer") {
    const { answer } = await bodyOf<{ answer: unknown }>(c);
    const question = await answerQuestion(user, id, typeof answer === "string" ? answer : "");
    // Not awaited: acting on the answer is a tool-calling turn that can take a minute. Its result
    // is recorded on the question (`answer_status`) and shown on /questions/closed.
    void actOnAnswer(user, question);
    return c.json({ id: question.id, status: question.status });
  }
  if (op === "reprocess") {
    const question = await getAnsweredQuestion(user, id);
    if (question.answerStatus === "done") throw new HttpError("The answer was already acted on", 409);
    // `running` also survives a bridge that died mid-turn, which is what reprocess recovers from,
    // so only a recent start blocks the rerun (`updated_at` is stamped when the status is set).
    const startedMs = question.answerStatus === "running" ? Date.parse(String(question.updatedAt)) : NaN;
    if (Date.now() - startedMs < RUNNING_FRESH_MS) throw new HttpError("The answer is still being acted on", 409);
    await assertAgentTurn(user);
    void actOnAnswer(user, question);
    return c.json({ id, status: question.status });
  }
  if (op === "dismiss" || op === "reopen") {
    const question = await (op === "dismiss" ? dismissQuestion(user, id) : reopenQuestion(user, id));
    return c.json({ id: question.id, status: question.status });
  }
  return c.json({ error: "op must be answer, dismiss, reopen or reprocess" }, 400);
});
