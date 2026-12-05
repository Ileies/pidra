#!/usr/bin/env bun
/**
 * Operator CLI for beta accounts: create an account with an invite link, issue a recovery link, list
 * accounts. Needs DATABASE_URL (the workstation's `.env`) and migrations 0005 + 0014 applied
 * (docs/operations.md, "Per-account sign-in"). The link carries the one-time code in its fragment, so
 * it never reaches a server log; send it over a channel only the invitee reads. It is shown once.
 *
 *   bun run account invite reader@example.com
 *   bun run account recover reader@example.com
 *   bun run account list
 */
import { AccountError, createAccount, findAccount, issueAccountAccess, listAccounts } from "../src/auth/accounts";
import type { AccessKind } from "../src/auth/tenant-beta-access";

/** The public address the link points at: production by default, since this runs against it from a workstation whose AUTH_* are the dev ones. */
const ORIGIN = (process.env.PIDRA_PUBLIC_ORIGIN ?? "https://pidra.de").replace(/\/$/, "");

export const joinLink = (code: string) => `${ORIGIN}/join#${code}`;

async function grant(email: string, kind: AccessKind, create: boolean): Promise<void> {
  let account = await findAccount(email);
  if (!account) {
    if (!create) throw new AccountError("No account with this address.");
    account = { user: await createAccount(email), role: "user", status: "active" };
    console.log(`Created account ${account.user}`);
  } else if (create) {
    throw new AccountError("An account with this address already exists. Use `recover` to issue a recovery link.");
  }
  if (account.status !== "active") throw new AccountError(`The account is ${account.status}; reactivate it first.`);
  const { code, expiresAt } = await issueAccountAccess(account.user, kind);
  console.log(`${kind === "invite" ? "Invite" : "Recovery"} link (valid until ${expiresAt.toISOString()}, single use):\n${joinLink(code)}`);
}

async function main(argv: string[]): Promise<void> {
  const [command, email] = argv;
  if (command === "invite" && email) return grant(email, "invite", true);
  if (command === "recover" && email) return grant(email, "recovery", false);
  if (command === "list" && argv.length === 1) {
    for (const a of await listAccounts()) {
      const state = a.hasPasskey ? "active" : a.invitePending ? "invited" : "no passkey, no pending invite";
      console.log(`${a.user}  ${a.email}  ${a.role}  ${a.status}  ${state}  created ${a.createdAt.toISOString().slice(0, 10)}`);
    }
    return;
  }
  throw new AccountError("Usage: bun run account <invite|recover> <email> | list");
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
    process.exit(0);
  } catch (error) {
    console.error(error instanceof AccountError ? error.message : `Failed: ${(error as Error).message}`);
    process.exit(1);
  }
}
