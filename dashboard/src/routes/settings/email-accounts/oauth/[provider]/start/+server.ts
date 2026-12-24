import type { RequestHandler } from "./$types";
import { error, redirect } from "@sveltejs/kit";
import { readForm } from "#lib/server/form.js";
import { parseMailAddress } from "#lib/mailAddress.js";
import { isMailOAuthProvider, MAIL_OAUTH } from "$pipeline/ingest/mail-oauth";
import { isMailboxKind, type MailboxKind } from "$pipeline/config/mailbox-kinds";
import { isUuid } from "$pipeline/util/ids";
import { listEmailAccounts } from "#lib/server/emailAccounts.js";
import { beginMailOAuth, MailOAuthNotConfigured, type OAuthIntent } from "#lib/server/mailOAuth.js";

/**
 * `POST /settings/email-accounts/oauth/<provider>/start`: from the add sheet (the typed `address` plus its handling fields) or from a
 * card's Reconnect (`reconnect=<account id>`). Parks the flow server-side and sends the browser to the provider's consent page; the
 * provider returns to `../callback`. A plain form post on purpose (no `use:enhance`): the answer is a redirect to another origin.
 * Online-only like the page (`lib/offline/onlineOnly.ts`).
 */

const back: (code: string) => never = (code) => redirect(303, `/settings/email-accounts?oauth=${code}`);

export const POST: RequestHandler = async ({ params, request, locals }) => {
  if (!isMailOAuthProvider(params.provider)) error(404, "Not found");
  const provider = params.provider;
  const user = locals.session!.user;
  const form = await readForm(request);

  let intent: OAuthIntent;
  let loginHint: string;
  const reconnect = form.text("reconnect");
  if (reconnect) {
    const account = isUuid(reconnect) ? (await listEmailAccounts(user)).find((a) => a.id === reconnect) : undefined;
    if (!account || account.authKind !== provider) back("not_found");
    intent = { kind: "reconnect", accountId: reconnect };
    loginHint = account!.user;
  } else {
    const address = parseMailAddress(form.text("address"));
    const kind = form.data.get("kind");
    if (!address || !isMailboxKind(kind)) back("failed");
    intent = {
      kind: "add",
      fields: {
        label: form.text("label"),
        folder: form.text("folder"),
        kind: kind as MailboxKind,
        customInstructions: form.text("customInstructions"),
        ignore: form.text("ignore").split(",").map((a) => a.trim()).filter(Boolean),
      },
    };
    loginHint = address!.address;
  }

  let target: string;
  try {
    target = beginMailOAuth(user, provider, intent, loginHint);
  } catch (err) {
    if (err instanceof MailOAuthNotConfigured) back("not_configured");
    throw err;
  }
  // SvelteKit 3 refuses an external redirect unless it is allowed; only the provider's own host is.
  redirect(303, target, { external: [MAIL_OAUTH[provider].authorizeUrl] });
};
