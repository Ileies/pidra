import type { Actions, PageServerLoad } from "./$types";
import { fail } from "@sveltejs/kit";
import { NewsletterSettingsError, listFeeds, createFeed, updateFeed, deleteFeed } from "#lib/server/newsletters.js";
import { loadPackage } from "#lib/server/package.js";
import { requestUser } from "#lib/server/requestUser.js";

const field = (data: FormData, name: string) => String(data.get(name) ?? "");

function settingsError(err: unknown) {
  if (err instanceof NewsletterSettingsError) return fail(400, { error: err.message });
  if (typeof err === "object" && err !== null && "code" in err && err.code === "23505") {
    return fail(400, { error: "That source already has an RSS feed." });
  }
  throw err;
}

export const load: PageServerLoad = async ({ locals }) => {
  const user = requestUser(locals);
  const [feeds, { rss }] = await Promise.all([listFeeds(user), loadPackage(user)]);
  return { feeds, rss };
};

export const actions: Actions = {
  createFeed: async ({ request, locals }) => {
    const user = requestUser(locals);
    const data = await request.formData();
    try {
      const feed = await createFeed(user, field(data, "sourceName"), field(data, "url"));
      return { message: "Feed added.", feed };
    } catch (err) { return settingsError(err); }
  },
  updateFeed: async ({ request, locals }) => {
    const user = requestUser(locals);
    const data = await request.formData();
    try {
      await updateFeed(user, field(data, "oldName"), field(data, "sourceName"), field(data, "url"));
      return { message: "Feed updated." };
    } catch (err) { return settingsError(err); }
  },
  deleteFeed: async ({ request, locals }) => {
    const user = requestUser(locals);
    const data = await request.formData();
    await deleteFeed(user, field(data, "sourceName"));
    return { message: "Feed removed. It will no longer be polled." };
  },
};
