import { isUuid } from "$pipeline/util/ids";
import type { Actions, PageServerLoad } from "./$types";
import { error, fail, redirect } from "@sveltejs/kit";
import { readForm } from "#lib/server/form.js";
import {
  deleteEmailAccount, EmailAccountError, getEmailAccount, readMailboxKind, setEmailAccountEnabled, updateEmailAccount, type EmailAccountInput,
} from "#lib/server/emailAccounts.js";
import { loadMailboxActivity, loadTopSenders } from "#lib/server/mailboxActivity.js";
import { requestUser } from "#lib/server/requestUser.js";

/**
 * `/settings/email-accounts/[id]`: one mailbox, its activity and its settings. `update` changes only the fields the submitted
 * form carries (the page saves one at a time), `setEnabled` switches reading the mailbox off and on, `delete` answers with a redirect to the list, because this page is gone then.
 * Online-only like the list; reconnecting an OAuth mailbox goes through `../oauth/<provider>/start`.
 */

export const load: PageServerLoad = async ({ params, locals }) => {
  if (!isUuid(params.id)) error(404, "No such email account");
  const user = requestUser(locals);
  const account = await getEmailAccount(user, params.id);
  if (!account) error(404, "No such email account");

  const [activity, senders] = await Promise.all([loadMailboxActivity(user, [account]), loadTopSenders(user, account.user)]);
  return { account, activity: activity[account.id], senders };
};

/** The fields present in the form, and only those: an absent one must stay as it is stored. */
function readPatch(data: FormData): Partial<EmailAccountInput> {
  const text = (name: string) => (data.has(name) ? String(data.get(name)) : undefined);
  const patch: Partial<EmailAccountInput> = {
    label: text("label"),
    host: text("host"),
    user: text("user"),
    password: text("password"),
    folder: text("folder"),
    kind: data.has("kind") ? readMailboxKind(data.get("kind")) : undefined,
    customInstructions: text("customInstructions"),
    ignore: text("ignore")?.split(/[,\n]/),
  };
  return Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
}

export const actions: Actions = {
  update: async ({ params, request, locals }) => {
    if (!isUuid(params.id)) error(404, "No such email account");
    const { data } = await readForm(request);
    try {
      const patch = readPatch(data);
      if (Object.keys(patch).length === 0) return fail(400, { error: "Nothing to save." });
      // The store reads a blank password as "keep the old one"; here it can only be a mistake.
      if (patch.password !== undefined && !patch.password.trim()) return fail(400, { error: "Enter the new password." });
      await updateEmailAccount(requestUser(locals), params.id, patch);
      return { ok: true, message: "Saved." };
    } catch (err) {
      if (err instanceof EmailAccountError) return fail(400, { error: err.message });
      throw err;
    }
  },

  setEnabled: async ({ params, request, locals }) => {
    if (!isUuid(params.id)) error(404, "No such email account");
    const wanted = (await readForm(request)).text("enabled");
    if (wanted !== "true" && wanted !== "false") return fail(400, { error: "Say whether the account should be on or off." });
    try {
      await setEmailAccountEnabled(requestUser(locals), params.id, wanted === "true");
      return { ok: true, message: wanted === "true" ? "Account switched on." : "Account switched off." };
    } catch (err) {
      if (err instanceof EmailAccountError) return fail(400, { error: err.message });
      throw err;
    }
  },

  delete: async ({ params, locals }) => {
    if (!isUuid(params.id)) error(404, "No such email account");
    await deleteEmailAccount(requestUser(locals), params.id);
    redirect(303, "/settings/email-accounts");
  },
};
