// `/contacts`: contacts are grouped by priority (an unknown stored value reads as normal), the
// search and the chips narrow them, and a failed save keeps the sheet open with its message.
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import ContactsPage from "../src/routes/contacts/+page.svelte";
import type { MirroredContact } from "../src/lib/mirror/types.js";
import { submitEnhanced } from "./mocks/app-forms.js";

afterEach(cleanup);

function contact(id: string, overrides: Partial<MirroredContact> = {}): MirroredContact {
  return {
    id,
    identifier: `${id}@example.com`,
    name: `Sender ${id}`,
    relationship: null,
    priority: "normal",
    contextNotes: null,
    firstSeen: "2026-10-01",
    updatedAt: null,
    locked: false,
    emailCount: 3,
    ...overrides,
  };
}

const CONTACTS = [
  contact("bank", { priority: "critical", relationship: "financial service" }),
  contact("host", { priority: "high", emailCount: 1 }),
  contact("shop"),
  contact("club", { priority: "medium" }),
];

const open = () => render(ContactsPage, { props: { data: { contacts: CONTACTS, mirrorEmpty: false }, form: null } as never });
const headings = () => [...document.querySelectorAll("h2[id^=priority-]")].map((h) => h.textContent?.replace(/\s+/g, " ").trim());
const names = () => [...document.querySelectorAll("section li span.font-medium")].map((s) => s.textContent);

describe("contacts page", () => {
  test("groups by priority, highest first, and reads an unknown priority as normal", () => {
    open();
    expect(headings()).toEqual(["Critical 1", "High priority 1", "Normal 2"]);
    expect(names()).toEqual(["Sender bank", "Sender host", "Sender shop", "Sender club"]);
  });

  test("search matches every word across the fields, and clearing the filters brings all back", async () => {
    const view = open();
    await fireEvent.input(view.getByLabelText("Search contacts"), { target: { value: "Financial BANK" } });
    expect(names()).toEqual(["Sender bank"]);
    await fireEvent.input(view.getByLabelText("Search contacts"), { target: { value: "nobody" } });
    await fireEvent.click(view.getByRole("button", { name: "Clear filters" }));
    expect(names().length).toBe(4);
  });

  test("a priority chip shows that group only, and a second tap shows all", async () => {
    const view = open();
    const chip = view.getByRole("button", { name: /^Normal/ });
    await fireEvent.click(chip);
    expect(headings()).toEqual(["Normal 2"]);
    await fireEvent.click(chip);
    expect(headings().length).toBe(3);
  });

  test("editing prefills the sheet; a failure stays in it and a success closes it", async () => {
    const view = open();
    await fireEvent.click(view.getByLabelText("Edit Sender club"));
    await tick();
    const form = () => document.querySelector<HTMLFormElement>("#contact-form");
    expect(new FormData(form()!).get("identifier")).toBe("club@example.com");
    expect(new FormData(form()!).get("priority")).toBe("normal");

    await submitEnhanced(form()!, { type: "failure", status: 400, data: { error: "Invalid priority" } });
    await tick();
    expect(document.querySelector("[role=alert]")?.textContent).toBe("Invalid priority");

    await submitEnhanced(form()!, { type: "success", status: 200, data: { ok: true } });
    await tick();
    expect(form()).toBeNull();
  });
});
