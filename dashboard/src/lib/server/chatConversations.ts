/**
 * `chat_conversations` writes made from the dashboard side: rename and delete. Sending a message
 * and creating a conversation go through the skills bridge (`/api/assistant/chat`), because that
 * is where the model call and the conversation's `origin`/`surface` are decided. These two are
 * dashboard-only management actions on `/chat` that never touch the model.
 */
import { userQuery } from "#lib/server/postgres.js";
import type { TenantId } from "$pipeline/db/tenant-id";

export class ConversationError extends Error {}

function normaliseTitle(raw: string): string {
  const title = (raw ?? "").trim().slice(0, 200);
  if (!title) throw new ConversationError("A conversation needs a title.");
  return title;
}

export async function renameConversation(user: TenantId, id: string, rawTitle: string): Promise<void> {
  const title = normaliseTitle(rawTitle);
  const [row] = await userQuery(user)`
    UPDATE public.chat_conversations SET title = ${title}
    WHERE user_id = ${user} AND id = ${id} RETURNING id
  `;
  if (!row) throw new ConversationError(`Conversation ${id} not found`);
}

/** Cascades to `chat_messages` (FK `ON DELETE CASCADE`). Idempotent, like every other delete in
 *  the dashboard: a replay against an already-gone row is success, not a 404. */
export async function deleteConversation(user: TenantId, id: string): Promise<void> {
  await userQuery(user)`DELETE FROM public.chat_conversations WHERE user_id = ${user} AND id = ${id}`;
}
