import Imap from "imap";
import type { EmailAccount } from "../config/email-accounts";
import { publicAddress } from "../util/public-host";
import { imapOptions } from "./imap-options";
import { accessTokenFor } from "./mail-access-token";

/** node-imap's own connTimeout and authTimeout cover a silent host but not a refused connection under Bun, so openImap also enforces this. */
const OPEN_DEADLINE_MS = 30000;

/**
 * Shared by the daily pipeline's incremental ingest and the Context Builder's bulk harvest - both connect to the same accounts, just over different lookback windows.
 * Always settles: under Bun an ECONNREFUSED is printed but never reaches the "error" listener, so a deadline rejects instead of leaving Phase 1 waiting forever.
 * The host is whatever the account typed in, so it is resolved here and the socket goes to that checked address (`publicAddress` throws for a loopback or LAN one).
 * An OAuth mailbox then gets a fresh access token (`accessTokenFor`), which rejects with a reconnect message when the grant is gone.
 */
export async function openImap(account: EmailAccount): Promise<Imap> {
  const address = await publicAddress(account.host);
  const accessToken = account.oauth ? await accessTokenFor(account) : undefined;
  return new Promise((resolve, reject) => {
    const imap = new Imap(imapOptions(account, address, accessToken));

    const deadline = setTimeout(() => {
      imap.destroy();
      reject(new Error(`IMAP connection to ${account.host} did not become ready within ${OPEN_DEADLINE_MS / 1000}s`));
    }, OPEN_DEADLINE_MS);

    imap.once("ready", () => {
      clearTimeout(deadline);
      resolve(imap);
    });
    imap.once("error", (err: Error) => {
      clearTimeout(deadline);
      reject(err);
    });
    imap.connect();
  });
}
