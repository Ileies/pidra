// The add-account sheet on /settings/email-accounts: the address step comes first and is checked in
// the browser, a provider that cannot be connected gets no form, and a supported one prefills it.
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import EmailAccountsPage from "../src/routes/settings/email-accounts/+page.svelte";
import { submitEnhanced } from "./mocks/app-forms.js";
import type { MailProviderMatch } from "../src/lib/server/mailProviders/index.js";

// The queries below search the whole document (the sheet's `<dialog>` holds the forms), so no
// earlier render may be left in it.
afterEach(cleanup);

function match(overrides: Partial<MailProviderMatch>): MailProviderMatch {
  return {
    address: "jane@example.org",
    providerId: "example",
    name: "Example Mail",
    access: "imap",
    matchedBy: "domain",
    host: "imap.example.org",
    user: "jane@example.org",
    oauth: null,
    oauthConfigured: false,
    instructionsHtml: "<p>Turn on IMAP in the settings.</p>",
    ...overrides,
  };
}

async function openAddSheet() {
  const view = render(EmailAccountsPage, { props: { data: { accounts: [] }, form: null } as never });
  await fireEvent.click(view.getAllByRole("button", { name: /add account/i })[0]);
  await tick();
  const lookup = view.container.ownerDocument.querySelector<HTMLFormElement>("#lookup-form");
  if (!lookup) throw new Error("the address step did not render");
  return { view, lookup };
}

async function enterAddress(lookup: HTMLFormElement, value: string) {
  const input = lookup.querySelector<HTMLInputElement>("input[name=address]")!;
  await fireEvent.input(input, { target: { value } });
}

const doc = () => document;
const accountForm = () => doc().querySelector<HTMLFormElement>("#account-form");
const field = (name: string) => accountForm()?.querySelector<HTMLInputElement>(`[name=${name}]`)?.value;

describe("add email account", () => {
  test("starts with the address alone and refuses a malformed one without asking the server", async () => {
    const { lookup } = await openAddSheet();
    expect(accountForm()).toBeNull();
    expect(lookup.querySelectorAll("input").length).toBe(1);

    await enterAddress(lookup, "jane@localhost");
    expect(await submitEnhanced(lookup, { type: "success", status: 200, data: { provider: match({}) } })).toBe(false);
    await tick();
    expect(doc().querySelector("[role=alert]")?.textContent).toContain("valid email address");
    expect(accountForm()).toBeNull();
  });

  test("a supported provider shows its instructions and prefills host, login and label", async () => {
    const { lookup } = await openAddSheet();
    await enterAddress(lookup, "jane@example.org");
    expect(await submitEnhanced(lookup, { type: "success", status: 200, data: { provider: match({}) } })).toBe(true);
    await tick();

    expect(doc().body.textContent).toContain("Turn on IMAP in the settings.");
    expect(field("host")).toBe("imap.example.org");
    expect(field("user")).toBe("jane@example.org");
    expect(field("label")).toBe("jane@example.org");
    expect(field("password")).toBe("");
  });

  test("a provider without IMAP gets an explanation and no form", async () => {
    const { lookup } = await openAddSheet();
    await enterAddress(lookup, "jane@tuta.io");
    await submitEnhanced(lookup, { type: "success", status: 200, data: { provider: match({ access: "none", name: "Tuta", host: "", user: "" }) } });
    await tick();

    expect(doc().body.textContent).toContain("Not supported");
    expect(accountForm()).toBeNull();
    await fireEvent.click([...doc().querySelectorAll("button")].find((b) => b.textContent?.includes("Use another address"))!);
    await tick();
    expect(doc().querySelector("#lookup-form")).not.toBeNull();
  });

  test("editing an account skips the address step", async () => {
    const account = {
      id: "00000000-0000-4000-8000-000000000001", label: "Private", host: "imap.example.org", user: "jane@example.org",
      authKind: "password", oauthError: null, oauthErrorAt: null,
      folder: "INBOX", isNewsAccount: false, customInstructions: null, ignore: null, createdAt: null, updatedAt: null,
    };
    const view = render(EmailAccountsPage, { props: { data: { accounts: [account] }, form: null } as never });
    await fireEvent.click(view.getByRole("button", { name: "Edit Private" }));
    await tick();
    expect(doc().querySelector("#lookup-form")).toBeNull();
    expect(field("host")).toBe("imap.example.org");
  });

  test("a server refusal stays on the address step with its message", async () => {
    const { lookup } = await openAddSheet();
    await enterAddress(lookup, "jane@example.com");
    await submitEnhanced(lookup, { type: "failure", status: 400, data: { error: "example.com does not receive mail." } });
    await tick();
    expect(doc().querySelector("[role=alert]")?.textContent).toContain("does not receive mail");
    expect(doc().querySelector("#lookup-form")).not.toBeNull();
  });
});

describe("OAuth mailboxes", () => {
  const google = (over: Partial<MailProviderMatch> = {}) => match({
    address: "jane@gmail.com", providerId: "gmail", name: "Gmail / Google Workspace", access: "oauth", oauth: "google",
    oauthConfigured: true, host: "", user: "", instructionsHtml: "<p>Sign in with Google.</p>", ...over,
  });
  const button = (text: string) => [...doc().querySelectorAll("button")].find((b) => b.textContent?.includes(text));
  const oauthAccount = (over: Record<string, unknown> = {}) => ({
    id: "00000000-0000-4000-8000-000000000002", label: "Work", host: "imap.gmail.com", user: "jane@gmail.com",
    authKind: "google", oauthError: null, oauthErrorAt: null,
    folder: "INBOX", isNewsAccount: false, customInstructions: null, ignore: null, createdAt: null, updatedAt: null, ...over,
  });

  test("a Google address gets a sign-in form with no host or password, posting to the provider's start route", async () => {
    const { lookup } = await openAddSheet();
    await enterAddress(lookup, "jane@gmail.com");
    await submitEnhanced(lookup, { type: "success", status: 200, data: { provider: google() } });
    await tick();

    const form = accountForm()!;
    expect(form.getAttribute("action")).toBe("/settings/email-accounts/oauth/google/start");
    expect(form.method.toLowerCase()).toBe("post");
    expect(field("address")).toBe("jane@gmail.com");
    expect(field("label")).toBe("jane@gmail.com");
    for (const name of ["host", "user", "password"]) expect(form.querySelector(`[name=${name}]`)).toBeNull();
    expect(form.querySelector("[name=folder]")).not.toBeNull();
    expect(button("Continue with Google")).toBeDefined();
  });

  test("without the server's app credentials there is no form, only the reason", async () => {
    const { lookup } = await openAddSheet();
    await enterAddress(lookup, "jane@gmail.com");
    await submitEnhanced(lookup, { type: "success", status: 200, data: { provider: google({ oauthConfigured: false }) } });
    await tick();

    expect(accountForm()).toBeNull();
    expect(doc().querySelector("[role=status]")?.textContent).toContain("not set up on this server");
    expect(button("Continue with Google")).toBeUndefined();
    expect(button("Use another address")).toBeDefined();
  });

  test("editing an OAuth mailbox keeps host and login hidden, has no password and offers Reconnect", async () => {
    const view = render(EmailAccountsPage, { props: { data: { accounts: [oauthAccount({ oauthError: "invalid_grant", oauthErrorAt: "2026-12-20T06:30:00Z" })] }, form: null } as never });
    await fireEvent.click(view.getByRole("button", { name: "Edit Work" }));
    await tick();

    expect(accountForm()!.getAttribute("action")).toBe("?/update");
    expect(accountForm()!.querySelector("[name=password]")).toBeNull();
    expect(accountForm()!.querySelector<HTMLInputElement>("[name=host]")!.type).toBe("hidden");
    expect(field("user")).toBe("jane@gmail.com");
    expect(doc().body.textContent).toContain("Signed in with Google as");
    expect(doc().body.textContent).toContain("no longer lets PIDRA read this mailbox (invalid_grant)");
    const reconnect = doc().querySelector<HTMLFormElement>("form[action='/settings/email-accounts/oauth/google/start']")!;
    expect(reconnect.querySelector<HTMLInputElement>("[name=reconnect]")!.value).toBe("00000000-0000-4000-8000-000000000002");
  });

  test("a card flags a dead grant and offers Reconnect, a healthy one does not", async () => {
    const view = render(EmailAccountsPage, {
      props: { data: { accounts: [oauthAccount({ oauthError: "invalid_grant" }), oauthAccount({ id: "00000000-0000-4000-8000-000000000003", label: "Fine", user: "a@gmail.com" })] }, form: null } as never,
    });
    expect(view.getAllByText("Reconnect needed").length).toBe(1);
    expect(view.getAllByRole("button", { name: "Reconnect" }).length).toBe(1);
  });
});
