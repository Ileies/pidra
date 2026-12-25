import { and, eq, inArray } from "drizzle-orm";
import { extractions, rawItems } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";
import { HttpError } from "../util/errors";
import { forModel } from "../util/extracted";
import { renderPromptText } from "./active-prompts";
import { synthesize } from "./openai";
import { DEEPEN_PROMPT } from "./prompts";
import { canSearchWeb } from "../search/account-key";
import { braveSearch } from "../search/brave";

/** A longer read of up to 10 of `user`'s extracted items, grounded in a news search on the first one's headline when the account can search the web. */
export async function deepen(user: TenantId, ids: string[]): Promise<string> {
  const rows = await withPipelineUser(user, (tx) => tx
    .select({
      id: extractions.id,
      extractedJson: extractions.extractedJson,
      sourceName: rawItems.sourceName,
      sourceType: rawItems.sourceType,
    })
    .from(extractions)
    .leftJoin(rawItems, and(eq(rawItems.userId, user), eq(rawItems.id, extractions.rawItemId)))
    .where(and(eq(extractions.userId, user), inArray(extractions.id, ids))));

  if (rows.length === 0) throw new HttpError("Items not found", 404);

  const top = rows[0].extractedJson as Record<string, unknown> | null;
  const topEntities = ((top?.entities ?? []) as string[]).slice(0, 3).join(" ");
  const query = [String(top?.headline ?? ""), topEntities].filter(Boolean).join(" ").slice(0, 200);

  const webResults = query && await canSearchWeb(user)
    ? (await braveSearch(user, query, 5, { kind: "news" })).results.map((r) => `${r.title} - ${r.description}`).join("\n")
    : "";

  const userContent = JSON.stringify({
    items: rows.map((r) => ({
      source: r.sourceName,
      source_type: r.sourceType,
      ...forModel(r.extractedJson),
    })),
    web_search_results: webResults || null,
  });

  const { text } = await synthesize(await renderPromptText(user, DEEPEN_PROMPT), userContent);
  return text;
}
