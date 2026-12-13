// Mail address syntax check shared by the add-account sheet and its `lookup` action, so the browser
// and the server refuse the same input. Syntax only: whether the domain receives mail is the
// server's MX lookup (`#lib/server/mailProviders/index.ts`).

export interface MailAddress {
  /** Trimmed, with the domain lowercased. */
  address: string;
  local: string;
  domain: string;
}

/** A dotted domain of letters, digits and hyphens with an alphabetic TLD; no IP literals. */
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** The unquoted dot-atom form; quoted local parts are legal but no mail provider hands them out. */
const LOCAL = /^(?=.{1,64}$)[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i;

/** The parsed address, or null when it is not a plain `local@domain.tld`. */
export function parseMailAddress(input: string): MailAddress | null {
  const trimmed = input.trim();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0) return null;
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1).toLowerCase();
  if (!LOCAL.test(local) || !DOMAIN.test(domain)) return null;
  return { address: `${local}@${domain}`, local, domain };
}
