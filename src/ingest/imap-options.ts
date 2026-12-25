// node-imap's connection options for one mailbox. Kept apart from `imap-client.ts` (which opens the socket) so the sign-in choice is testable on its own.
import type Imap from "imap";
import type { EmailAccount } from "../config/email-accounts";
import { xoauth2String } from "./mail-oauth";

/**
 * An OAuth mailbox passes `xoauth2` (from a fresh access token) and its empty `password`: node-imap prefers XOAUTH2 when the server
 * offers it and otherwise refuses with "no supported authentication method" instead of sending a blank LOGIN. Its certificate is
 * checked, because the host is Google's or Microsoft's and a bearer token must not go to an impostor; password mailboxes keep the
 * long-standing unchecked certificate (many small hosts). `address` is the already checked IP to connect to (`publicAddress`); the
 * host name only goes into `servername`, which is also what the certificate is checked against, so nothing resolves it a second time.
 */
export function imapOptions(account: EmailAccount, address: string, accessToken?: string): Imap.Config {
  return {
    user: account.user,
    password: account.password,
    ...(accessToken ? { xoauth2: xoauth2String(account.user, accessToken) } : {}),
    host: address,
    port: 993,
    tls: true,
    tlsOptions: { rejectUnauthorized: account.oauth !== undefined, servername: account.host },
    authTimeout: 10000,
    connTimeout: 15000,
  };
}
