import type { Actions, PageServerLoad } from "./$types";
import { fail } from "@sveltejs/kit";
import { bridgeAction } from "#lib/server/bridge.js";
import { NewsletterSettingsError, createFeed, listFeeds } from "#lib/server/newsletters.js";
import { onboardingState } from "#lib/server/onboarding.js";
import { loadPackage } from "#lib/server/package.js";
import { requestUser } from "#lib/server/requestUser.js";
import { SettingsError, loadSettings, saveLanguages } from "#lib/server/settings.js";
import { STARTER_FEEDS } from "#lib/onboarding.js";

/**
 * `/welcome`: the first-run checklist of a new account (language, a mail account, news sources,
 * starter questions). Every step is an existing writer: the settings store, the feed store, and the
 * bridge for the questions queue. Online-only; nothing here is required, the page just shows what is
 * still empty.
 */
export const load: PageServerLoad = async ({ locals }) => {
  const user = requestUser(locals);
  const [state, settings, feeds, pkg] = await Promise.all([onboardingState(user), loadSettings(user), listFeeds(user), loadPackage(user)]);
  return { rss: pkg.rss, assistant: pkg.agentMessages !== 0, state, contentLanguage: settings.contentLanguage, addedFeeds: feeds.map((feed) => feed.url) };
};

export const actions: Actions = {
  language: async ({ request, locals }) => {
    const user = requestUser(locals);
    const code = String((await request.formData()).get("contentLanguage") ?? "");
    try {
      await saveLanguages(user, { contentLanguage: code });
      return { message: "Language saved. Briefings are written in it from the next one." };
    } catch (err) {
      if (err instanceof SettingsError) return fail(400, { error: err.message });
      throw err;
    }
  },

  addFeed: async ({ request, locals }) => {
    const user = requestUser(locals);
    const key = String((await request.formData()).get("key") ?? "");
    const feed = STARTER_FEEDS.find((candidate) => candidate.key === key);
    if (!feed) return fail(400, { error: "That feed is not on the list." });
    try {
      await createFeed(user, feed.name, feed.url);
      return { message: `${feed.name} added. It is read from the next briefing on.` };
    } catch (err) {
      if (err instanceof NewsletterSettingsError) return fail(400, { error: err.message });
      if (typeof err === "object" && err !== null && "code" in err && err.code === "23505") return fail(400, { error: "That feed is already added." });
      throw err;
    }
  },

  starterQuestions: ({ locals }) =>
    bridgeAction(requestUser(locals), "/api/onboarding/starter-questions", { method: "POST" }, (body: { added: number }) => ({
      message: body.added > 0 ? "Questions added. Answer them whenever you like." : "Those questions are already in your queue.",
    })),
};
