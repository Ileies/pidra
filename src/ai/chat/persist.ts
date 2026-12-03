import { and, eq, sql as drizzleSql } from "drizzle-orm";
import { chatConversations, chatMessages, type ChatToolCall } from "../../db/schema";
import { withPipelineUser } from "../../db/tenant";
import type { TenantId } from "../../db/tenant-id";
import type { TurnContext } from "./context";

/** One short unit: the assistant message and the conversation's `updated_at` move together or not at all. */
export async function persistAssistantTurn(
  user: TenantId,
  conversationId: string,
  reply: string,
  toolCalls: ChatToolCall[],
  ctx: TurnContext,
): Promise<void> {
  await withPipelineUser(user, async (tx) => {
    await tx.insert(chatMessages).values({
      userId: user,
      conversationId,
      role: "assistant",
      content: reply,
      toolCalls: toolCalls.length > 0 ? toolCalls : null,
      pageContext: ctx,
    });
    await tx.update(chatConversations).set({ updatedAt: drizzleSql`now()` })
      .where(and(eq(chatConversations.userId, user), eq(chatConversations.id, conversationId)));
  });
}
