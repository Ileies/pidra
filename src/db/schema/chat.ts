import { foreignKey, index, pgTable, text, unique, uuid } from "drizzle-orm/pg-core";
import { createdAt, jsonb, pk, updatedAt } from "./columns";
import { ownerId } from "./tenancy";

export const chatConversations = pgTable("chat_conversations", {
  userId: ownerId(),
  id: pk(),
  title: text("title"),
  /** The surface the conversation started on - for grouping and labelling in /chat. */
  surface: text("surface"),
  origin: text("origin"), // widget | page
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("chat_conversations_user_id_idx").on(t.userId), unique("chat_conversations_owner_id_uq").on(t.userId, t.id)]);

/** What the assistant was looking at when a turn was taken, snapshotted per message because the user navigates mid-conversation. */
export interface PageContextSnapshot {
  surface: string;
  route: string;
  digest?: string;
  focus?: { kind: string; id: string; label?: string }[];
}

export interface ChatToolCall {
  call_id: string;
  name: string;
  arguments: Record<string, unknown>;
  result?: string;
  status?: string;
}

export const chatMessages = pgTable("chat_messages", {
  userId: ownerId(),
  id: pk(),
  conversationId: uuid("conversation_id").notNull(),
  role: text("role").notNull(), // user | assistant
  content: text("content").notNull().default(""),
  /** Skill calls the assistant made on this turn, with their results, for replay and display. */
  toolCalls: jsonb("tool_calls").$type<ChatToolCall[]>(),
  /** The page the turn was taken on, as sent by the client and validated server-side. */
  pageContext: jsonb("page_context").$type<PageContextSnapshot>(),
  createdAt: createdAt(),
}, (t) => [
  index("chat_messages_user_id_idx").on(t.userId),
  foreignKey({ name: "chat_messages_conversation_id_owner_fk", columns: [t.userId, t.conversationId], foreignColumns: [chatConversations.userId, chatConversations.id] }).onDelete("cascade"),
]);
