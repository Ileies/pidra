import type { Actions, PageServerLoad } from "./$types";
import { readForm } from "#lib/server/form.js";
import { fail } from "@sveltejs/kit";
import {
  listEmailAccounts,
  createEmailAccount,
  updateEmailAccount,
  deleteEmailAccount,
  EmailAccountError,
  type EmailAccountInput,
} from "#lib/server/emailAccounts.js";
import { lookupMailProvider, MailLookupError } from "#lib/server/mailProviders/index.js";
import { mailOAuthConfigured, oauthNotice } from "#lib/server/mailOAuth.js";

/**
 * `/settings/email-accounts`: live credential management (actions `create`/`update`/`delete`),
 * plus `lookup`, the add-account sheet's address step (address -> provider config, writes nothing).
 * Mailboxes at Google and Microsoft sign in through `./oauth/<provider>/start` and `callback` instead of `create`;
 * the callback comes back here with `?oauth=<code>`, which `load` turns into a notice.
 * Online-only (`ONLINE_ONLY`) since an offline mirror must never hold a copy of credentials.
 */

function accountError(err: unknown) {
  if (err instanceof EmailAccountError) return fail(400, { error: err.message });
  throw err;
}

function readInput(data: FormData): EmailAccountInput {
  return {
    label: String(data.get("label") ?? ""),
    host: String(data.get("host") ?? ""),
    user: String(data.get("user") ?? ""),
    password: String(data.get("password") ?? ""),
    folder: String(data.get("folder") ?? ""),
    isNewsAccount: data.get("isNewsAccount") === "on",
    customInstructions: String(data.get("customInstructions") ?? ""),
    ignore: String(data.get("ignore") ?? "")
      .split(",")
      .map((a) => a.trim())
      .filter(Boolean),
  };
}

export const load: PageServerLoad = async ({ locals, url }) => {
  return {
    accounts: await listEmailAccounts(locals.session!.user),
    /** The result of a sign-in at Google or Microsoft, from the callback's redirect. */
    oauthNotice: oauthNotice(url.searchParams.get("oauth")),
  };
};

export const actions: Actions = {
  lookup: async ({ request }) => {
    const form = await readForm(request);
    try {
      return { provider: await lookupMailProvider(form.text("address"), mailOAuthConfigured) };
    } catch (err) {
      if (err instanceof MailLookupError) return fail(400, { error: err.message });
      throw err;
    }
  },

  create: async ({ request, locals }) => {
    const form = await readForm(request);
    try {
      await createEmailAccount(locals.session!.user, readInput(form.data));
      return { ok: true, message: "Account added." };
    } catch (err) {
      return accountError(err);
    }
  },

  update: async ({ request, locals }) => {
    const form = await readForm(request);
    const id = form.text("id");
    if (!id) return fail(400, { error: "Missing account id" });

    try {
      await updateEmailAccount(locals.session!.user, id, readInput(form.data));
      return { ok: true, message: "Account updated." };
    } catch (err) {
      return accountError(err);
    }
  },

  delete: async ({ request, locals }) => {
    const form = await readForm(request);
    const id = form.text("id");
    if (!id) return fail(400, { error: "Missing account id" });

    await deleteEmailAccount(locals.session!.user, id);
    return { ok: true, message: "Account deleted." };
  },
};
