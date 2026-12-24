import type { Actions } from "./$types";
import { readForm } from "#lib/server/form.js";
import { fail } from "@sveltejs/kit";
import { bridgeAction, jsonPost } from "#lib/server/bridge.js";
import { requestUser } from "#lib/server/requestUser.js";
import { PRIORITIES } from "./priorities.js";

/**
 * The sender directory's one write (`update`). The read side is `+page.ts`.
 *
 * Editing goes through the bridge's correction endpoint rather than writing the row here: a
 * contact row is harvested context, so the same rules apply as to the assistant's own edits -
 * field-level merge, `previous_state` snapshot, row locked against a re-seed. That is also why it
 * stays online-only and never enters the offline outbox: replayed days later
 * against a row that may have moved, a locking merge is the one write where a stale base does
 * lasting damage.
 */

const EDITABLE = ["name", "relationship", "priority", "contextNotes"] as const;

export const actions: Actions = {
  update: async ({ request, locals }) => {
    const form = await readForm(request);
    const identifier = form.text("identifier");
    if (!identifier) return fail(400, { error: "Missing contact identifier" });

    const fields: Record<string, string | null> = {};
    for (const key of EDITABLE) {
      const raw = form.data.get(key);
      if (raw === null) continue;
      const value = String(raw).trim();
      fields[key] = value === "" ? null : value;
    }

    if (fields.priority && !PRIORITIES.some((priority) => priority === fields.priority)) {
      return fail(400, { error: "Invalid priority" });
    }

    // Every briefing and the monthly harvest read this as fact, so it says only what was filled in and
    // never describes a blank field.
    const who = [fields.name, fields.relationship].filter(Boolean).join(", ");
    const statement =
      form.text("statement") ||
      [who ? `${identifier} is ${who}.` : `The directory entry of ${identifier} was edited.`, fields.contextNotes].filter(Boolean).join(" ");

    return bridgeAction(
      requestUser(locals),
      "/api/context/corrections",
      jsonPost({ target_kind: "contact", target_key: identifier, operation: "amend", statement, fields, source: "dashboard" }),
      (body: { applied?: string }) => ({ ok: true, message: body.applied ?? "Contact updated." }),
    );
  },
};
