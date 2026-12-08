import type { Actions } from "./$types";
import { readForm } from "#lib/server/form.js";
import { fail } from "@sveltejs/kit";
import { renderMarkdown } from "#lib/markdown.js";
import { parseIds, UUID_RE } from "#lib/ids.js";
import { requestUser } from "#lib/server/requestUser.js";
import { rateTenantExtraction } from "#lib/server/tenantExtractions.js";
import { bridgeAction, jsonPost } from "#lib/server/bridge.js";

/** Actions only (`rate`, and `deepen`, a model call through the bridge: online only). The read side is `+page.ts`; see `[date]/+page.server.ts`. */
export const actions: Actions = {
  rate: async ({ request, locals }) => {
    const user = requestUser(locals);
    const form = await readForm(request);
    const extractionId = form.text("extraction_id");
    const signal = form.text("signal");

    if (!extractionId || !UUID_RE.test(extractionId)) return fail(400, { error: "Invalid extraction id" });
    if (signal !== "1" && signal !== "-1") return fail(400, { error: "Invalid signal" });

    const eventType = await rateTenantExtraction(user, extractionId, signal);
    if (!eventType) return fail(404, { error: "Extraction not found" });
    return { rated: extractionId, eventType };
  },

  deepen: async ({ params, locals }) => {
    const { date, ids } = params;
    const idList = parseIds(ids);
    if (idList.length === 0) return fail(400, { error: "No valid item IDs" });

    return bridgeAction(requestUser(locals), "/api/deepen", jsonPost({ ids: idList, date }), (body: { text: string }) => ({
      deepDiveHtml: renderMarkdown(body.text),
    }));
  },
};
