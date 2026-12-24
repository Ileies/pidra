// The assistant's tool loop without its storage: converse -> run the tool calls -> repeat. `stream.ts`
// wraps it with the conversation rows and `executeSkill`; `scripts/answer-dry-run.ts` runs the same
// loop with simulated writes, so what is tuned there is what runs in production.
import { errMessage } from "../../util/text";
import type { ChatToolCall } from "../../db/schema";
import type { TenantId } from "../../db/tenant-id";
import { loadPromptVars } from "../../settings/store";
import { converse, type ConverseOptions, type ResponseInput } from "../openai";
import { systemPrompt, type TurnContext } from "./context";
import { MAX_TOOL_RESULT_CHARS } from "./history";
import { skillTools, skillTouches } from "./tools";

// Hard stop so a model looping on a failing tool cannot run up a bill.
const MAX_TOOL_ROUNDS = 8;

export type TurnEvent =
  | { type: "conversation"; id: string }
  | { type: "tool_call"; name: string; arguments: Record<string, unknown> }
  | { type: "tool_result"; name: string; status: string; message: string }
  | { type: "text"; text: string }
  | { type: "done"; reply: string; toolCalls: ChatToolCall[]; touched: string[] }
  | { type: "error"; message: string };

/** Runs one skill call. Only `status === "executed"` counts as a change. */
export type SkillRunner = (name: string, args: Record<string, unknown>) => Promise<{ status: string; message: string }>;

export interface TurnOptions extends Pick<ConverseOptions, "reasoningEffort" | "maxOutputTokens"> {
  maxToolRounds?: number;
}

export interface TurnResult {
  reply: string;
  toolCalls: ChatToolCall[];
  touched: string[];
  /** Set when a model call failed. The rest still says what ran before it, which has to stay on record. */
  error?: string;
}

async function* runToolCall(
  call: { callId: string; name: string; argumentsJson?: string | null },
  run: SkillRunner,
): AsyncGenerator<TurnEvent, { output: string; record: ChatToolCall }> {
  let args: Record<string, unknown>;
  try {
    args = call.argumentsJson ? JSON.parse(call.argumentsJson) : {};
  } catch {
    const message = `arguments were not valid JSON: ${call.argumentsJson}`;
    yield { type: "tool_result", name: call.name, status: "failed", message };
    return { output: message, record: { call_id: call.callId, name: call.name, arguments: {}, result: message, status: "failed" } };
  }

  yield { type: "tool_call", name: call.name, arguments: args };
  const { status, message } = await run(call.name, args);
  yield { type: "tool_result", name: call.name, status, message };
  return {
    output: `${status}: ${message}`.slice(0, MAX_TOOL_RESULT_CHARS),
    record: { call_id: call.callId, name: call.name, arguments: args, result: message, status },
  };
}

/** One user turn over `input` (history plus the new message). Never throws for a model failure: see `TurnResult.error`. */
export async function* runTurn(
  user: TenantId,
  ctx: TurnContext,
  input: ResponseInput,
  run: SkillRunner,
  opts: TurnOptions = {},
): AsyncGenerator<TurnEvent, TurnResult> {
  const maxRounds = opts.maxToolRounds ?? MAX_TOOL_ROUNDS;
  const toolCalls: ChatToolCall[] = [];
  const touched = new Set<string>();
  let reply = "";
  const result = () => ({ reply, toolCalls, touched: [...touched] });

  const tools = await skillTools(user, ctx.surface);
  const vars = await loadPromptVars(user);
  try {
    for (let round = 0; round <= maxRounds; round++) {
      const answer = await converse(systemPrompt(ctx, vars), input, {
        tools,
        maxOutputTokens: opts.maxOutputTokens ?? 4096,
        reasoningEffort: opts.reasoningEffort,
      });
      if (answer.text) {
        reply = answer.text;
        yield { type: "text", text: answer.text };
      }
      if (answer.functionCalls.length === 0) break;

      // The model's own items have to be replayed verbatim: `store: false` means the API holds no
      // state, so a function_call_output with no preceding function_call is rejected.
      input.push(...answer.output);
      for (const call of answer.functionCalls) {
        const { output, record } = yield* runToolCall(call, run);
        input.push({ type: "function_call_output", call_id: call.callId, output });
        toolCalls.push(record);
        if (record.status === "executed") for (const store of skillTouches(call.name)) touched.add(store);
      }

      if (round === maxRounds) {
        reply = reply || "I stopped after too many tool calls in one turn. Tell me what to do next.";
      }
    }
  } catch (err) {
    const message = errMessage(err);
    reply = reply || `The run was interrupted: ${message}`;
    return { ...result(), error: message };
  }
  return result();
}
