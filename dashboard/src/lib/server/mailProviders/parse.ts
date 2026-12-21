/**
 * Mail provider configs: parsing, validation and matching, kept free of Vite and DNS so the
 * config test (`dashboard/tests/mail-providers.test.ts`) can run every file through it under Bun.
 *
 * One provider per `providers/<id>.md`: YAML frontmatter, then the Markdown instructions the
 * add-account sheet shows after the address step.
 *
 *   ---
 *   name: Example Mail                 # shown as the heading
 *   domains: [example.com, example.net] # address domains this config answers for, lowercase
 *   mx: [mx.example.com]               # optional: MX host suffixes, for custom domains hosted there
 *   access: imap                       # imap | restricted (works for some plans) | oauth (sign-in button) | none (no form)
 *   host: imap.example.com             # optional: prefills the IMAP host
 *   username: address                  # optional: address | local-part, prefills the login
 *   oauth: google                      # required with `access: oauth`, forbidden otherwise: google | microsoft
 *   ---
 *
 * `access: oauth` shows a "Sign in with <provider>" button instead of the host and password form; its host
 * comes from `MAIL_OAUTH` (`src/ingest/mail-oauth.ts`), so a config sets no `host` or `username` for it.
 * `default.md` is required, has no `domains` and answers for every address nothing else claims.
 * The instructions may use `{domain}` (the address's domain) and `{provider}` (the mail host's
 * domain from MX, else the address's domain); both are syntax-checked domains, so they are safe
 * to insert into a link. The port is always 993 (`src/ingest/imap-client.ts`), so no config sets one.
 */

import { isMailOAuthProvider, MAIL_OAUTH_PROVIDERS, type MailOAuthProvider } from "$pipeline/ingest/mail-oauth";

export type MailAccess = "imap" | "restricted" | "oauth" | "none";
export type UsernamePattern = "address" | "local-part";

export interface MailProvider {
  id: string;
  name: string;
  domains: string[];
  mx: string[];
  access: MailAccess;
  host: string | null;
  username: UsernamePattern | null;
  /** The OAuth2 provider behind the sign-in button; set exactly when `access` is `oauth`. */
  oauth: MailOAuthProvider | null;
  /** Markdown, placeholders not yet filled. */
  instructions: string;
}

export const DEFAULT_PROVIDER_ID = "default";

const ACCESS: readonly MailAccess[] = ["imap", "restricted", "oauth", "none"];
const USERNAME: readonly UsernamePattern[] = ["address", "local-part"];
const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

export class MailProviderConfigError extends Error {}

function hostList(id: string, key: string, value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && HOSTNAME.test(v))) {
    throw new MailProviderConfigError(`${id}: "${key}" must be a list of lowercase domain names`);
  }
  return value;
}

/** One config file; throws `MailProviderConfigError` naming the file on any malformed field. */
export function parseMailProvider(id: string, raw: string): MailProvider {
  const parts = FRONTMATTER.exec(raw);
  if (!parts) throw new MailProviderConfigError(`${id}: missing the --- frontmatter block`);
  let meta: unknown;
  try {
    meta = Bun.YAML.parse(parts[1]);
  } catch (err) {
    throw new MailProviderConfigError(`${id}: frontmatter is not valid YAML (${(err as Error).message})`);
  }
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
    throw new MailProviderConfigError(`${id}: frontmatter must be a mapping`);
  }
  const m = meta as Record<string, unknown>;

  const known = new Set(["name", "domains", "mx", "access", "host", "username", "oauth"]);
  const unknown = Object.keys(m).filter((k) => !known.has(k));
  if (unknown.length) throw new MailProviderConfigError(`${id}: unknown key(s) ${unknown.join(", ")}`);

  if (typeof m.name !== "string" || !m.name.trim()) throw new MailProviderConfigError(`${id}: "name" is required`);
  if (!ACCESS.includes(m.access as MailAccess)) {
    throw new MailProviderConfigError(`${id}: "access" must be one of ${ACCESS.join(", ")}`);
  }
  if (m.host !== undefined && (typeof m.host !== "string" || !HOSTNAME.test(m.host))) {
    throw new MailProviderConfigError(`${id}: "host" must be a lowercase host name`);
  }
  if (m.username !== undefined && !USERNAME.includes(m.username as UsernamePattern)) {
    throw new MailProviderConfigError(`${id}: "username" must be one of ${USERNAME.join(", ")}`);
  }
  if (m.access === "oauth") {
    if (!isMailOAuthProvider(m.oauth)) {
      throw new MailProviderConfigError(`${id}: "oauth" must be one of ${MAIL_OAUTH_PROVIDERS.join(", ")} with access: oauth`);
    }
    if (m.host !== undefined || m.username !== undefined) {
      throw new MailProviderConfigError(`${id}: an oauth config sets no "host" or "username" (the host comes from the provider)`);
    }
  } else if (m.oauth !== undefined) {
    throw new MailProviderConfigError(`${id}: "oauth" is only allowed with access: oauth`);
  }

  const domains = hostList(id, "domains", m.domains);
  if (id === DEFAULT_PROVIDER_ID ? domains.length > 0 : domains.length === 0) {
    throw new MailProviderConfigError(
      id === DEFAULT_PROVIDER_ID ? `${id}: the default config must not list domains` : `${id}: "domains" needs at least one entry`,
    );
  }

  const instructions = parts[2].trim();
  if (!instructions) throw new MailProviderConfigError(`${id}: the Markdown instructions are empty`);

  return {
    id,
    name: m.name.trim(),
    domains,
    mx: hostList(id, "mx", m.mx),
    access: m.access as MailAccess,
    host: (m.host as string | undefined) ?? null,
    username: (m.username as UsernamePattern | undefined) ?? null,
    oauth: m.access === "oauth" ? (m.oauth as MailOAuthProvider) : null,
    instructions,
  };
}

/** Every config, checked as a set: a default exists and no domain or MX suffix is claimed twice. */
export function parseMailProviders(files: Record<string, string>): MailProvider[] {
  const providers = Object.entries(files).map(([id, raw]) => parseMailProvider(id, raw));
  if (!providers.some((p) => p.id === DEFAULT_PROVIDER_ID)) {
    throw new MailProviderConfigError(`missing ${DEFAULT_PROVIDER_ID}.md`);
  }
  for (const key of ["domains", "mx"] as const) {
    const owner = new Map<string, string>();
    for (const p of providers) {
      for (const value of p[key]) {
        const previous = owner.get(value);
        if (previous) throw new MailProviderConfigError(`${value} is listed under "${key}" in both ${previous} and ${p.id}`);
        owner.set(value, p.id);
      }
    }
  }
  return providers;
}

export function providerForDomain(providers: MailProvider[], domain: string): MailProvider | null {
  return providers.find((p) => p.domains.includes(domain)) ?? null;
}

/** The first MX host (in the given order) that equals or ends in a provider's `mx` suffix. */
export function providerForMx(providers: MailProvider[], exchanges: string[]): MailProvider | null {
  for (const exchange of exchanges) {
    const host = exchange.toLowerCase().replace(/\.$/, "");
    const hit = providers.find((p) => p.mx.some((suffix) => host === suffix || host.endsWith(`.${suffix}`)));
    if (hit) return hit;
  }
  return null;
}

export function defaultProvider(providers: MailProvider[]): MailProvider {
  return providers.find((p) => p.id === DEFAULT_PROVIDER_ID)!;
}

/**
 * The registrable part of a mail host, by the common shapes rather than the public suffix list:
 * `mx01.mail.hostpoint.ch` -> `hostpoint.ch`, `mx.example.co.uk` -> `example.co.uk`.
 */
export function registrableDomain(host: string): string {
  const labels = host.toLowerCase().replace(/\.$/, "").split(".");
  if (labels.length <= 2) return labels.join(".");
  const [second, tld] = labels.slice(-2);
  const keep = tld.length === 2 && second.length <= 3 ? 3 : 2;
  return labels.slice(-keep).join(".");
}

/** The login a provider's `username` pattern derives from the address, or "" without a pattern. */
export function loginFor(pattern: UsernamePattern | null, address: { address: string; local: string }): string {
  if (pattern === "address") return address.address;
  if (pattern === "local-part") return address.local;
  return "";
}

/** Fills `{domain}` and `{provider}`; both values must already be syntax-checked domain names. */
export function fillInstructions(markdown: string, values: { domain: string; provider: string }): string {
  return markdown.replaceAll("{domain}", values.domain).replaceAll("{provider}", values.provider);
}
