/**
 * Address -> mail provider for the add-account sheet's `lookup` action: domain match first, then
 * the domain's MX hosts (custom domains hosted at a known provider), then `providers/default.md`.
 * Formats and rules for the config files are in `./parse.ts`.
 */

import { resolveMx } from "node:dns/promises";
import { renderMarkdown } from "#lib/markdown.js";
import { parseMailAddress } from "#lib/mailAddress.js";
import type { MailOAuthProvider } from "$pipeline/ingest/mail-oauth";
import {
  defaultProvider,
  fillInstructions,
  loginFor,
  parseMailProviders,
  providerForDomain,
  providerForMx,
  registrableDomain,
  type MailAccess,
  type MailProvider,
} from "./parse";

/** What the sheet renders after the address step. */
export interface MailProviderMatch {
  address: string;
  providerId: string;
  name: string;
  access: MailAccess;
  /** How the config was found; `default` means no config knows this provider. */
  matchedBy: "domain" | "mx" | "default";
  /** Prefill values, "" when the config does not set them. */
  host: string;
  user: string;
  /** The OAuth2 provider behind the sign-in button; set exactly when `access` is `oauth`. */
  oauth: MailOAuthProvider | null;
  /** Whether this server holds that provider's app credentials (`MAIL_<PROVIDER>_CLIENT_ID` and `_SECRET`); without them the button cannot work. */
  oauthConfigured: boolean;
  /** Sanitised HTML from the config's Markdown. */
  instructionsHtml: string;
}

export class MailLookupError extends Error {}

const MX_TIMEOUT_MS = 4000;

let cache: MailProvider[] | null = null;

/**
 * Parsed once per process. The glob sits inside the function because Vite inlines it at build
 * time while plain Bun (the db tests import this route's `+page.server.ts`) has no
 * `import.meta.glob`; only the lookup action ever calls this.
 */
function providers(): MailProvider[] {
  if (!cache) {
    const modules = import.meta.glob<string>("./providers/*.md", { query: "?raw", import: "default", eager: true });
    const files = Object.fromEntries(
      Object.entries(modules).map(([path, raw]) => [path.replace(/^.*\/([^/]+)\.md$/, "$1"), raw]),
    );
    cache = parseMailProviders(files);
  }
  return cache;
}

type MxResult = { exchanges: string[] } | { noMail: true } | { unknown: true };

/** MX hosts by priority. "No mail" only for a definite answer; timeouts and resolver errors are unknown. */
async function lookupMx(domain: string): Promise<MxResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const records = await Promise.race([
      resolveMx(domain),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("MX lookup timed out"), { code: "ETIMEOUT" })), MX_TIMEOUT_MS);
      }),
    ]);
    const exchanges = records.sort((a, b) => a.priority - b.priority).map((r) => r.exchange).filter(Boolean);
    // An empty exchange is RFC 7505's null MX: the domain states it accepts no mail.
    return exchanges.length ? { exchanges } : { noMail: true };
  } catch (err) {
    const code = (err as { code?: string }).code;
    return code === "ENOTFOUND" || code === "ENODATA" ? { noMail: true } : { unknown: true };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Throws `MailLookupError` for a malformed address or a domain that definitely receives no mail.
 * `oauthConfigured` says whether the server has a provider's app credentials; this module stays free of env access.
 */
export async function lookupMailProvider(
  input: string, oauthConfigured: (provider: MailOAuthProvider) => boolean = () => false,
): Promise<MailProviderMatch> {
  const parsed = parseMailAddress(input);
  if (!parsed) throw new MailLookupError("Enter a valid email address, like you@example.com.");

  const all = providers();
  let provider = providerForDomain(all, parsed.domain);
  let matchedBy: MailProviderMatch["matchedBy"] = "domain";
  let mailHost = parsed.domain;

  if (!provider) {
    const mx = await lookupMx(parsed.domain);
    if ("noMail" in mx) {
      throw new MailLookupError(`${parsed.domain} does not receive mail. Check the address for typos.`);
    }
    if ("exchanges" in mx) {
      provider = providerForMx(all, mx.exchanges);
      // An MX host no config claims is not evidence of where the mailbox lives: forwarders and
      // spam filters sit there too, and the default text would send the user to a host with no IMAP.
      if (provider) {
        mailHost = registrableDomain(mx.exchanges[0]);
        matchedBy = "mx";
      }
    }
  }
  if (!provider) {
    provider = defaultProvider(all);
    matchedBy = "default";
  }

  // `{provider}` is the MX host only for a config matched through it, otherwise the address's own domain.
  const markdown = fillInstructions(provider.instructions, { domain: parsed.domain, provider: mailHost });
  return {
    address: parsed.address,
    providerId: provider.id,
    name: provider.name,
    access: provider.access,
    matchedBy,
    host: provider.host ?? "",
    user: loginFor(provider.username, parsed),
    oauth: provider.oauth,
    oauthConfigured: provider.oauth !== null && oauthConfigured(provider.oauth),
    instructionsHtml: renderMarkdown(markdown),
  };
}
