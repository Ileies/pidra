import { isDateKey } from "$pipeline/util/ids";
import type { PageServerLoad } from "./$types";
import { error } from "@sveltejs/kit";
import { requestUser } from "#lib/server/requestUser.js";
import { loadTriage } from "#lib/server/triage.js";

export const load: PageServerLoad = async ({ params, locals }) => {
  const { date } = params;
  if (!isDateKey(date)) error(404, "Not found");

  const { items, summary } = await loadTriage(requestUser(locals), date);
  return { date, items, summary };
};
