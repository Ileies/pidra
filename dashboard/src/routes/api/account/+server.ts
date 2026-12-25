import type { RequestHandler } from "./$types";
import { getAccount } from "#lib/server/auth.js";
import { loadPackage } from "#lib/server/package.js";
import { requestUser } from "#lib/server/requestUser.js";

/** The signed-in account's e-mail, role and package, for the settings page and `accountPackage`. Never anyone else's. */
export const GET: RequestHandler = async ({ locals }) => {
  const user = requestUser(locals);
  const [account, pkg] = await Promise.all([getAccount(user), loadPackage(user)]);
  return account ? Response.json({ ...account, package: pkg }, { headers: { "cache-control": "private, no-store" } }) : Response.json({ error: "unauthorized" }, { status: 401 });
};
