import type { Actions, PageServerLoad } from "./$types";
import { error, fail } from "@sveltejs/kit";
import { requireTenantId } from "$pipeline/db/tenant-id";
import { DEFAULT_PACKAGE, isPackageId } from "$pipeline/usage/packages";
import { getAccount, rpConfig } from "#lib/server/auth.js";
import { accountDirectory } from "#lib/server/pipelineAuth.js";
import { requestUser } from "#lib/server/requestUser.js";

/**
 * `/admin`: the operator's account list, packages, invites and recovery links (the page twin of
 * `bun run account`). Gated on the signed-in account's own `admin` role, read from its row and
 * re-checked on every action; everyone else gets a plain 404. The one-time link is returned in the
 * action result only, never stored or logged.
 */
async function requireAdmin(locals: App.Locals) {
  const user = requestUser(locals);
  if ((await getAccount(user))?.role !== "admin") error(404, "Not found");
  return user;
}

const linkFor = (code: string) => `${rpConfig().origin.replace(/\/$/, "")}/join#${code}`;

export const load: PageServerLoad = async ({ locals }) => {
  await requireAdmin(locals);
  const { listAccounts } = await accountDirectory();
  return { accounts: (await listAccounts()).map((a) => ({ ...a, createdAt: a.createdAt.toISOString() })) };
};

export const actions: Actions = {
  package: async ({ request, locals }) => {
    await requireAdmin(locals);
    const { AccountError, changePackage } = await accountDirectory();
    const form = await request.formData();
    const email = String(form.get("email") ?? "").trim();
    try {
      const pkg = await changePackage(email, form.get("package"));
      return { message: `${email} is on ${pkg.label} now.` };
    } catch (err) {
      if (err instanceof AccountError) return fail(400, { error: err.message });
      throw err;
    }
  },

  invite: async ({ request, locals }) => {
    await requireAdmin(locals);
    const { AccountError, changePackage, createAccount, issueAccountAccess } = await accountDirectory();
    const form = await request.formData();
    const email = String(form.get("email") ?? "").trim();
    const chosen = form.get("package") ?? DEFAULT_PACKAGE;
    if (!isPackageId(chosen)) return fail(400, { error: "That is not a package." });
    try {
      const user = await createAccount(email);
      await changePackage(email, chosen);
      const { code, expiresAt } = await issueAccountAccess(user, "invite");
      return { link: linkFor(code), kind: "invite", email, expiresAt: expiresAt.toISOString() };
    } catch (err) {
      if (err instanceof AccountError) return fail(400, { error: err.message });
      throw err;
    }
  },

  recover: async ({ request, locals }) => {
    await requireAdmin(locals);
    const { findAccount, issueAccountAccess } = await accountDirectory();
    const email = String((await request.formData()).get("email") ?? "").trim();
    const account = await findAccount(email);
    if (!account || account.status !== "active") return fail(400, { error: "No active account with this address." });
    const { code, expiresAt } = await issueAccountAccess(requireTenantId(account.user), "recovery");
    return { link: linkFor(code), kind: "recovery", email, expiresAt: expiresAt.toISOString() };
  },
};
