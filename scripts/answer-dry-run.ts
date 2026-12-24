/**
 * Tunes what the assistant does with an answered question, without answering it.
 *
 *   bun run scripts/answer-dry-run.ts <question id or part of its text> "<answer>" [<question> "<answer>" ...]
 *
 * Runs the real turn of `src/questions/process-answer.ts`: same prompt, same skills, same message,
 * several model calls. Reading skills run for real against the database (and Google); a skill that
 * writes is only printed and answered as if it had worked, and web search is skipped because it
 * spends the shared daily quota. The question stays open and nothing is stored. Give several pairs
 * to try them at once: they share one connection pool, where one process each would use up the
 * production database's connection slots.
 */
import { and, eq, ilike } from "drizzle-orm";
import { normaliseContext } from "../src/ai/chat/context";
import { runTurn } from "../src/ai/chat/turn";
import { ownerUserId } from "../src/db/owner";
import { questions } from "../src/db/schema";
import { withPipelineUser } from "../src/db/tenant";
import { describeReach } from "../src/notes/reach";
import { getNote } from "../src/notes/store";
import { listFromText, normaliseSteps, normaliseTargets, targetsFromParams } from "../src/notes/targeting";
import { answerMessage } from "../src/questions/answer-brief";
import { ANSWER_CONTEXT, ANSWER_TURN } from "../src/questions/process-answer";
import { askedFrom } from "../src/questions/store";
import { getSkill } from "../src/skills/loader";
import { errMessage } from "../src/util/text";

type Args = Record<string, unknown>;

const argv = process.argv.slice(2);
if (argv.length === 0 || argv.length % 2 !== 0) {
  console.error('Usage: bun run scripts/answer-dry-run.ts <question id or part of its text> "<answer>" [...]');
  process.exit(1);
}
const user = ownerUserId();

async function findQuestion(target: string) {
  const byId = /^[0-9a-f-]{36}$/.test(target);
  const matches = await withPipelineUser(user, (tx) => tx.select().from(questions)
    .where(and(eq(questions.userId, user), byId ? eq(questions.id, target) : ilike(questions.question, `%${target}%`))));
  if (matches.length === 1) return matches[0]!;
  throw new Error(matches.length === 0
    ? `No question matches "${target}".`
    : `${matches.length} questions match "${target}":\n${matches.map((q) => `  ${q.id} ${q.question}`).join("\n")}`);
}

/** Read-only skills that still act outside the database or spend a shared quota. */
const SKIPPED = new Set(["run_web_search", "create_file"]);

/** What the real write would have answered, where that answer steers the assistant's next step. */
async function writeResult(name: string, args: Args, written: Map<string, Args>): Promise<string> {
  if (name === "write_note" || name === "update_note") {
    const id = name === "write_note" ? crypto.randomUUID() : String(args.note_id);
    const stored = name === "update_note" && !written.has(id) ? await getNote(user, id) : null;
    const before = written.get(id) ?? (stored ? { scope: stored.scope, content: stored.content, steps: stored.steps.join(","), appliesTo: stored.appliesTo } : {});
    const targets = targetsFromParams(args);
    const note = { ...before, ...args, appliesTo: targets ? normaliseTargets(targets) : before.appliesTo ?? null };
    written.set(id, note);
    const { scope = "global", steps, content = "", appliesTo } = note as { scope?: string; steps?: unknown; content?: string; appliesTo: never };
    return `Note id=${id} saved. ${await describeReach(user, { scope, steps: normaliseSteps(listFromText(steps)), content, appliesTo })}`;
  }
  const fields = ["fields", "name", "relationship", "priority", "context_notes"];
  if (name === "revise_context" && args.target_kind === "contact" && !fields.some((f) => args[f])) {
    return "Correction recorded as a statement, but no contact field was given that differs, so the contact itself is unchanged. If it should say this too, call again with the fields.";
  }
  return `${name} done.`;
}

async function dryRun(target: string, answer: string): Promise<string> {
  const question = await findQuestion(target);
  const { reason } = await askedFrom(user, question.id);
  const message = await answerMessage(user, { ...question, status: "answered", answer }, reason);
  const out = [`--- message to the assistant\n${message}\n`];

  const written = new Map<string, Args>();
  const simulate = async (name: string, args: Args) => {
    const skill = getSkill(name);
    if (!skill) return { status: "unknown_skill", message: `Unknown skill: ${name}` };
    if (SKIPPED.has(name)) return { status: "failed", message: `${name} is not available right now` };
    try {
      const result = skill.touches.length > 0
        ? await writeResult(name, args, written)
        : await skill.execute(args, { user, executionId: "dry-run", triggeredBy: "chat", actor: "chat", timeZone: "UTC" });
      return { status: "executed", message: result };
    } catch (err) {
      return { status: "failed", message: errMessage(err) };
    }
  };

  const turn = runTurn(user, normaliseContext(ANSWER_CONTEXT), [{ role: "user", content: message }], simulate, ANSWER_TURN);
  let step = await turn.next();
  while (!step.done) {
    const event = step.value;
    if (event.type === "tool_call") {
      const writes = (getSkill(event.name)?.touches.length ?? 0) > 0;
      out.push(`${writes ? "WRITE" : "read "} ${event.name} ${JSON.stringify(event.arguments, null, writes ? 2 : 0)}`);
    } else if (event.type === "tool_result") {
      out.push(`      -> ${event.status}: ${event.message.slice(0, 600)}\n`);
    }
    step = await turn.next();
  }
  if (step.value.error) out.push(`FAILED: ${step.value.error}`);
  out.push(`--- reply shown to the reader\n${step.value.reply}`);
  return out.join("\n");
}

const pairs = Array.from({ length: argv.length / 2 }, (_, i) => [argv[2 * i]!, argv[2 * i + 1]!] as const);
await Promise.all(pairs.map(async ([target, answer]) => {
  const report = await dryRun(target, answer).catch((err) => `FAILED: ${errMessage(err)}`);
  console.log(`=== ${target}: "${answer.slice(0, 60)}"\n${report}\n`);
}));
console.log("Dry run: nothing stored.");
process.exit(0);
