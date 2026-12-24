import type { Actions, PageServerLoad } from "./$types";
import { readForm } from "#lib/server/form.js";
import { fail } from "@sveltejs/kit";
import {
  listEmailAccounts,
  createEmailAccount,
  EmailAccountError,
  readMailboxKind,
  type EmailAccountInput,
} from "#lib/server/emailAccounts.js";
import { loadMailboxActivity } from "#lib/server/mailboxActivity.js";
import { lookupMailProvider, MailLookupError } from "#lib/server/mailProviders/index.js";
import { mailOAuthConfigured, oauthNotice } from "#lib/server/mailOAuth.js";
import { requestUser } from "#lib/server/requestUser.js";

/**
 * `/settings/email-accounts`: every mailbox with its activity, and adding one (`create`, plus `lookup`, the add sheet's
 * address step: address -> provider config, writes nothing). Changing and deleting one is `[id]/+page.server.ts`.
 * Mailboxes at Google and Microsoft sign in through `./oauth/<provider>/start` and `callback` instead of `create`;
 * the callback comes back here with `?oauth=<code>`, which `load` turns into a notice.
 * Online-only (`ONLINE_ONLY`) since an offline mirror must never hold a copy of credentials.
 */

function readInput(data: FormData): EmailAccountInput {
  return {
    label: String(data.get("label") ?? ""),
    host: String(data.get("host") ?? ""),
    user: String(data.get("user") ?? ""),
    password: String(data.get("password") ?? ""),
    folder: String(data.get("folder") ?? ""),
    kind: readMailboxKind(data.get("kind")),
    customInstructions: String(data.get("customInstructions") ?? ""),
    ignore: String(data.get("ignore") ?? "").split(","),
  };
}

export const load: PageServerLoad = async ({ locals, url }) => {
  const user = requestUser(locals);
  const accounts = await listEmailAccounts(user);
  return {
    accounts,
    /** By account id. */
    activity: await loadMailboxActivity(user, accounts),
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
      await createEmailAccount(requestUser(locals), readInput(form.data));
      return { ok: true, message: "Account added." };
    } catch (err) {
      if (err instanceof EmailAccountError) return fail(400, { error: err.message });
      throw err;
    }
  },
};
