import { chatConversations, chatMessages, type ChatToolCall } from "../../db/schema";
import { withPipelineUser } from "../../db/tenant";
import type { TenantId } from "../../db/tenant-id";
import { and, eq } from "drizzle-orm";
import { executeSkill } from "../../skills/execute";
import { normaliseContext, type TurnContext, type TurnContextInput } from "./context";
import { buildHistory } from "./history";
import { persistAssistantTurn } from "./persist";
import { runTurn, type TurnEvent, type TurnOptions } from "./turn";

// One stored assistant turn: opens the conversation, runs the tool loop (`turn.ts`) with every call
// going through executeSkill (surface-gated), and records the result.
// Writes `chat_conversations` / `chat_messages` (via persist.ts); streamed by src/server/routes/chat.ts.

export type { TurnEvent } from "./turn";

export interface ChatTurn {
  conversationId: string;
  reply: string;
  toolCalls: ChatToolCall[];
  /** Stores this turn changed. Empty means the page the user is on is still current. */
  touched: string[];
}

/** The conversation a turn belongs to: the one named, which must exist, or a new one titled from the message. */
async function openConversation(user: TenantId, conversationId: string | undefined, text: string, ctx: TurnContext, origin: string): Promise<string> {
  if (conversationId) {
    const [existing] = await withPipelineUser(user, (tx) => tx.select({ id: chatConversations.id }).from(chatConversations)
      .where(and(eq(chatConversations.userId, user), eq(chatConversations.id, conversationId))).limit(1));
    if (!existing) throw new Error(`no conversation ${conversationId}`);
    return conversationId;
  }
  const [created] = await withPipelineUser(user, (tx) => tx
    .insert(chatConversations)
    .values({ userId: user, title: text.slice(0, 80), surface: ctx.surface, origin })
    .returning({ id: chatConversations.id }));
  return created.id;
}

/**
 * One user turn, emitted as events so the widget can show tool calls as they execute instead of
 * a spinner. The model call itself is not token-streamed: on the flex tier the wait is dominated
 * by queueing and tool rounds, not by token emission.
 */
export async function* streamMessage(
  user: TenantId,
  userMessage: string,
  conversationId: string | undefined,
  contextInput: TurnContextInput = {},
  origin = "widget",
  opts: TurnOptions = {},
): AsyncGenerator<TurnEvent> {
  const text = userMessage.trim();
  if (!text) throw new Error("message is required");

  const ctx = normaliseContext(contextInput);
  const id = await openConversation(user, conversationId, text, ctx, origin);
  yield { type: "conversation", id };

  const history = await buildHistory(user, id);
  await withPipelineUser(user, (tx) => tx.insert(chatMessages).values({
    userId: user,
    conversationId: id,
    role: "user",
    content: text,
    pageContext: ctx,
  }));

  const turn = yield* runTurn(user, ctx, [...history, { role: "user", content: text }], (name, args) =>
    executeSkill(user, name, args, "chat", { surface: ctx.surface, conversationId: id, timeZone: ctx.timeZone }), opts);

  // A failed turn is recorded too, so a write that already happened stays visible in the transcript.
  await persistAssistantTurn(user, id, turn.reply, turn.toolCalls, ctx);
  if (turn.error) yield { type: "error", message: turn.error };
  else yield { type: "done", reply: turn.reply, toolCalls: turn.toolCalls, touched: turn.touched };
}

/** The non-streaming form, for the plain JSON endpoint. Same loop, collected. */
export async function sendMessage(
  user: TenantId,
  userMessage: string,
  conversationId?: string,
  contextInput: TurnContextInput = {},
  origin = "page",
  opts: TurnOptions = {},
): Promise<ChatTurn> {
  let id = conversationId ?? "";
  let reply = "";
  let toolCalls: ChatToolCall[] = [];
  let touched: string[] = [];

  for await (const event of streamMessage(user, userMessage, conversationId, contextInput, origin, opts)) {
    if (event.type === "conversation") id = event.id;
    else if (event.type === "text") reply = event.text;
    else if (event.type === "done") {
      reply = event.reply;
      toolCalls = event.toolCalls;
      touched = event.touched;
    } else if (event.type === "error") {
      throw new Error(event.message);
    }
  }

  return { conversationId: id, reply, toolCalls, touched };
}
