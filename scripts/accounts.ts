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
 *   bun run account package reader@example.com mail|news|pro   (what each includes: src/usage/packages.ts)
 *   bun run account export reader@example.com [--out dir]
 *   bun run account delete reader@example.com --expect-db pidra > delete.sql   (prints SQL for a superuser; deletes nothing itself)
 */
import { resolve } from "node:path";
import { buildAccountDeletionSql } from "../src/auth/account-deletion";
import { exportAccount } from "../src/auth/account-export";
import { AccountError, changePackage, createAccount, findAccount, issueAccountAccess, listAccounts } from "../src/auth/accounts";
import type { AccessKind } from "../src/auth/tenant-beta-access";
import { contextBuilderDirFor } from "../src/config/data-dir";
import { isOwnerAccount } from "../src/db/owner";
import { describePackage } from "../src/usage/packages";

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

/** Everything the account owns, minus credentials, as files in `--out` (default `./pidra-export-<id prefix>-<day>`). Prints counts only. */
async function exportData(email: string, out: string | undefined): Promise<void> {
  const account = await findAccount(email);
  if (!account) throw new AccountError("No account with this address.");
  const dir = resolve(out ?? `pidra-export-${account.user.slice(0, 8)}-${new Date().toISOString().slice(0, 10)}`);
  const manifest = await exportAccount(account.user, email.trim(), dir);
  const rows = Object.values(manifest.tables).reduce((sum, n) => sum + n, 0);
  console.log(`Exported ${rows} rows from ${Object.keys(manifest.tables).length} tables to ${dir} (private: files are 0600). Send it over a channel only the account holder reads.`);
}

/** Prints the superuser script that deletes the account; nothing is deleted by this command. */
async function deletionScript(email: string, expectDb: string | undefined): Promise<void> {
  if (!expectDb) throw new AccountError("Usage: bun run account delete <email> --expect-db <database> > delete.sql");
  const account = await findAccount(email);
  if (!account) throw new AccountError("No account with this address.");
  if (account.role === "admin" || isOwnerAccount(account.user)) throw new AccountError("Refusing to delete the owner or an admin account.");
  process.stdout.write(buildAccountDeletionSql({ user: account.user, expectDb }));
  // stderr, so redirecting the script to a file keeps it pure SQL.
  console.error(`Run the script as a superuser on the database host, then remove the account's Context Builder files there (this machine's path shown; use the host's CONTEXT_BUILDER_DIR):\n  rm -rf ${contextBuilderDirFor(account.user)}\nBackups keep the data until they rotate (docs/operations.md, "Backups").`);
}

const flag = (argv: string[], name: string) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};

async function main(argv: string[]): Promise<void> {
  const [command, email] = argv;
  if (command === "invite" && email) return grant(email, "invite", true);
  if (command === "recover" && email) return grant(email, "recovery", false);
  if (command === "package" && email) {
    const pkg = await changePackage(email, argv[2]);
    console.log(`${email} is on ${pkg.label}: ${describePackage(pkg)}`);
    return;
  }
  if (command === "export" && email) return exportData(email, flag(argv, "--out"));
  if (command === "delete" && email) return deletionScript(email, flag(argv, "--expect-db"));
  if (command === "list" && argv.length === 1) {
    for (const a of await listAccounts()) {
      const state = a.hasPasskey ? "active" : a.invitePending ? "invited" : "no passkey, no pending invite";
      console.log(`${a.user}  ${a.email}  ${a.role}  ${a.status}  ${a.package.id}  ${state}  created ${a.createdAt.toISOString().slice(0, 10)}`);
    }
    return;
  }
  throw new AccountError("Usage: bun run account <invite|recover|package|export|delete> <email> | list");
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
