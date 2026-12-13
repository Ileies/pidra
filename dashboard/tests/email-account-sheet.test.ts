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
