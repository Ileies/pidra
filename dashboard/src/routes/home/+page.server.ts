import type { Actions, PageServerLoad } from "./$types";
import { fail, redirect } from "@sveltejs/kit";
import { errMessage } from "$pipeline/util/text";
import { fmtDate } from "#lib/format.js";
import { rpConfig } from "#lib/server/auth.js";
import { readForm } from "#lib/server/form.js";
import { joinLaunchList, leaveLaunchList, type ListOutcome } from "#lib/server/launchList.js";

/**
 * `/home`: the public homepage. The auth gate sends a signed-out `/` here (`/` itself is a mirrored route, whose
 * document is the app shell). It ships no JavaScript: a visitor downloads neither the app's bundle nor, through
 * `app.html`, its service worker. So both forms are plain posts that redirect on success (`?list=`), and a signed-in
 * reader must be redirected away: nothing would hydrate to lift the `data-applock` their documents start with.
 */
export const csr = false;

export const load: PageServerLoad = ({ locals, url }) => {
  if (locals.session) redirect(303, "/");
  const list = url.searchParams.get("list");
  return {
    origin: rpConfig().origin.replace(/\/$/, ""),
    today: fmtDate(new Date()),
    list: list === "joined" || list === "left" ? list : null,
  };
};

const PROBLEM: Record<Exclude<ListOutcome, "ok">, { status: number; error: string }> = {
  invalid: { status: 400, error: "That doesn’t look like an email address. Check it and try again." },
  limited: { status: 429, error: "Too many tries from your network. Wait an hour, then try again." },
};

async function answer(form: "join" | "leave", email: string, change: () => Promise<ListOutcome>) {
  let outcome: ListOutcome;
  try {
    outcome = await change();
  } catch (err) {
    console.error(`launch list (${form}): ${errMessage(err)}`);
    return fail(503, { form, email, error: "That didn’t go through, and it’s our fault. Try again in a few minutes." });
  }
  if (outcome === "ok") return null;
  const { status, error } = PROBLEM[outcome];
  return fail(status, { form, email, error });
}

export const actions: Actions = {
  join: async ({ request, getClientAddress }) => {
    const { text } = await readForm(request);
    // The field is hidden from people, so only a bot fills it in. It gets the normal answer and is not stored.
    if (!text("company")) {
      const problem = await answer("join", text("email"), () => joinLaunchList(text("email"), getClientAddress()));
      if (problem) return problem;
    }
    redirect(303, "/home?list=joined#notify");
  },

  leave: async ({ request, getClientAddress }) => {
    const { text } = await readForm(request);
    const problem = await answer("leave", text("email"), () => leaveLaunchList(text("email"), getClientAddress()));
    if (problem) return problem;
    redirect(303, "/home?list=left#address");
  },
};
