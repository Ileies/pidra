import type { RequestHandler } from "./$types";
import { getAccount } from "#lib/server/auth.js";
import { requestUser } from "#lib/server/requestUser.js";

/** The signed-in account's e-mail and role, for the settings page ("Signed in as ..."). Never anyone else's. */
export const GET: RequestHandler = async ({ locals }) => {
  const account = await getAccount(requestUser(locals));
  return account ? Response.json(account, { headers: { "cache-control": "private, no-store" } }) : Response.json({ error: "unauthorized" }, { status: 401 });
};
