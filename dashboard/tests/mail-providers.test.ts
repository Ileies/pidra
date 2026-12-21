// Every mail provider config under `src/lib/server/mailProviders/providers/` parses as a set, and the
// address check, matching and prefill rules the add-account sheet relies on hold.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseMailAddress } from "../src/lib/mailAddress.js";
import {
  defaultProvider,
  fillInstructions,
  loginFor,
  MailProviderConfigError,
  parseMailProvider,
  parseMailProviders,
  providerForDomain,
  providerForMx,
  registrableDomain,
} from "../src/lib/server/mailProviders/parse.js";

const DIR = join(import.meta.dir, "../src/lib/server/mailProviders/providers");
const files = Object.fromEntries(
  readdirSync(DIR).filter((f) => f.endsWith(".md")).map((f) => [f.slice(0, -3), readFileSync(join(DIR, f), "utf8")]),
);
const providers = parseMailProviders(files);

describe("provider configs", () => {
  test("all files parse, the default exists, and the ones the owner named behave as stated", () => {
    expect(defaultProvider(providers).id).toBe("default");
    for (const domain of ["tuta.com", "tuta.io", "tutanota.com", "tutanota.de", "tutamail.com"]) {
      expect(providerForDomain(providers, domain)).toMatchObject({ id: "tuta", access: "none" });
    }
    expect(providerForDomain(providers, "mail.com")).toMatchObject({ access: "restricted", host: "imap.mail.com" });
  });

  test("Gmail and Outlook sign in with OAuth2, every other config has no OAuth provider", () => {
    expect(providerForDomain(providers, "gmail.com")).toMatchObject({ access: "oauth", oauth: "google", host: null });
    expect(providerForDomain(providers, "googlemail.com")).toMatchObject({ id: "gmail", oauth: "google" });
    for (const domain of ["outlook.com", "hotmail.com", "live.com"]) {
      expect(providerForDomain(providers, domain)).toMatchObject({ id: "outlook", access: "oauth", oauth: "microsoft" });
    }
    // A custom domain hosted at Google or Microsoft is found by MX and gets the same sign-in.
    expect(providerForMx(providers, ["aspmx.l.google.com."])).toMatchObject({ oauth: "google" });
    expect(providerForMx(providers, ["example-com.mail.protection.outlook.com"])).toMatchObject({ oauth: "microsoft" });
    for (const p of providers) expect(p.oauth !== null).toBe(p.access === "oauth");
  });

  test("the default instructions link a search for the provider's IMAP settings", () => {
    const filled = fillInstructions(defaultProvider(providers).instructions, { domain: "example.org", provider: "mailhost.example" });
    expect(filled).toContain("https://www.google.com/search?q=mailhost.example+IMAP+settings");
    expect(filled).not.toMatch(/\{(domain|provider)\}/);
  });

  test("a malformed config is refused with its file name", () => {
    const ok = "---\nname: X\ndomains: [x.test]\naccess: imap\n---\nText";
    expect(parseMailProvider("x", ok)).toMatchObject({ host: null, username: null, mx: [] });
    const bad: [string, RegExp][] = [
      ["no frontmatter", /frontmatter/],
      ["---\nname: X\naccess: imap\n---\nText", /"domains"/],
      ["---\nname: X\ndomains: [x.test]\naccess: maybe\n---\nText", /"access"/],
      ["---\nname: X\ndomains: [x.test]\naccess: imap\nport: 143\n---\nText", /unknown key/],
      ["---\nname: X\ndomains: [X.Test]\naccess: imap\n---\nText", /lowercase/],
      ["---\nname: X\ndomains: [x.test]\naccess: imap\nusername: login\n---\nText", /"username"/],
      ["---\nname: X\ndomains: [x.test]\naccess: imap\n---\n", /empty/],
      ["---\nname: X\ndomains: [x.test]\naccess: oauth\n---\nText", /"oauth" must be one of google, microsoft/],
      ["---\nname: X\ndomains: [x.test]\naccess: oauth\noauth: yahoo\n---\nText", /"oauth" must be one of/],
      ["---\nname: X\ndomains: [x.test]\naccess: oauth\noauth: google\nhost: imap.x.test\n---\nText", /no "host" or "username"/],
      ["---\nname: X\ndomains: [x.test]\naccess: imap\noauth: google\n---\nText", /only allowed with access: oauth/],
    ];
    expect(parseMailProvider("x", "---\nname: X\ndomains: [x.test]\naccess: oauth\noauth: microsoft\n---\nText"))
      .toMatchObject({ access: "oauth", oauth: "microsoft", host: null });
    for (const [raw, message] of bad) expect(() => parseMailProvider("x", raw)).toThrow(message);
    expect(() => parseMailProvider("default", ok)).toThrow(MailProviderConfigError);
  });

  test("a domain claimed by two configs, or a missing default, fails the whole set", () => {
    const a = "---\nname: A\ndomains: [x.test]\naccess: imap\n---\nA";
    const fallback = "---\nname: D\naccess: imap\n---\nD";
    expect(() => parseMailProviders({ a, b: a, default: fallback })).toThrow(/both a and b/);
    expect(() => parseMailProviders({ a })).toThrow(/default/);
  });
});

describe("matching and prefill", () => {
  test("MX hosts match by suffix in priority order, never by substring", () => {
    expect(providerForMx(providers, ["aspmx.l.google.com."])?.id).toBe("gmail");
    expect(providerForMx(providers, ["nothing.example", "mx01.emig.gmx.net"])?.id).toBe("gmx");
    expect(providerForMx(providers, ["notgoogle.com"])).toBeNull();
  });

  test("the registrable part of a mail host", () => {
    expect(registrableDomain("mx01.mail.hostpoint.ch")).toBe("hostpoint.ch");
    expect(registrableDomain("mx.example.co.uk")).toBe("example.co.uk");
    expect(registrableDomain("example.com.")).toBe("example.com");
  });

  test("the username pattern derives the login from the address", () => {
    const address = { address: "jane.doe@example.org", local: "jane.doe" };
    expect(loginFor("address", address)).toBe("jane.doe@example.org");
    expect(loginFor("local-part", address)).toBe("jane.doe");
    expect(loginFor(null, address)).toBe("");
  });
});

describe("address check", () => {
  test("accepts plain addresses and lowercases only the domain", () => {
    expect(parseMailAddress("  Jane.Doe+news@Example.ORG ")).toEqual({ address: "Jane.Doe+news@example.org", local: "Jane.Doe+news", domain: "example.org" });
  });

  test("refuses what is not local@domain.tld", () => {
    for (const input of ["", "jane", "@example.org", "jane@", "jane@localhost", "jane@example", "jane@[127.0.0.1]", "ja ne@example.org", "jane..doe@example.org", "jane@exa_mple.org", "jane@-example.org"]) {
      expect(parseMailAddress(input)).toBeNull();
    }
  });
});
