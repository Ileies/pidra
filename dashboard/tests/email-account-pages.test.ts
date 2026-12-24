// The mailbox table on /settings/email-accounts (order, averaging period, reconnect) and the detail page behind it: a page to
// read, where each field opens its own editor and posts only itself.
import { describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, within } from "@testing-library/svelte";
import { tick } from "svelte";
import ListPage from "../src/routes/settings/email-accounts/+page.svelte";
import DetailPage from "../src/routes/settings/email-accounts/[id]/+page.svelte";
import { fmtRate } from "../src/lib/format.js";
import { mailboxStatus, perWeek, type MailboxActivity } from "../src/lib/mailbox.js";
import { submitEnhanced } from "./mocks/app-forms.js";

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

const account = (id: string, over: Record<string, unknown> = {}) => ({
  id, label: id, host: "imap.example.org", user: `${id}@example.org`, authKind: "password", oauthError: null, oauthErrorAt: null, disabledAt: null,
  folder: "INBOX", kind: "personal", customInstructions: null, ignore: null, createdAt: ago(300), updatedAt: ago(300), ...over,
});
const period = (received: number, weekly: number | null, used = 0) => ({ received, used, dropped: 0, perWeek: weekly });
const activity = (over: Partial<MailboxActivity> = {}): MailboxActivity => ({
  status: "working", lastAttemptAt: ago(0.2), lastOkAt: ago(0.2), failure: null, lastMailAt: ago(1), since: ago(300), total: 40,
  weeks: Array(12).fill(1), periods: { "4w": period(4, 1, 1), "12w": period(12, 1), "1y": period(40, 1) }, ...over,
});

function list(entries: [Record<string, unknown> & { id: string }, MailboxActivity][]) {
  const view = render(ListPage, {
    props: { data: { accounts: entries.map(([a]) => a), activity: Object.fromEntries(entries.map(([a, b]) => [a.id, b])), oauthNotice: null }, form: null } as never,
  });
  // `DataTable` renders the rows twice, as a table and as cards for narrow screens; CSS shows one of them.
  const rows = () => within(view.getByRole("table")).getAllByRole("row").slice(1);
  return { view, rows, labels: () => rows().map((row) => row.querySelector("a")!.textContent) };
}

describe("the table", () => {
  const busy = { periods: { "4w": period(80, 20, 40), "12w": period(120, 10), "1y": period(200, 5) } };
  const fading = { periods: { "4w": period(8, 2), "12w": period(360, 30), "1y": period(900, 25) } };

  test("puts what needs attention first, then the busiest, and follows the chosen period", async () => {
    const { view, rows, labels } = list([
      [account("fading"), activity(fading)],
      [account("busy"), activity(busy)],
      [account("broken"), activity({ status: "failed", failure: { kind: "auth", detail: "x" }, lastOkAt: ago(3) })],
    ]);
    expect(labels()).toEqual(["broken", "busy", "fading"]);
    expect(rows()[1]!.textContent).toContain("20.0");
    expect(rows()[1]!.textContent).toContain("50%");
    expect(rows()[0]!.textContent).toContain("Last read failed");
    expect(rows()[0]!.textContent).toContain("Server rejected the login, last read 3d ago");
    expect(view.container.textContent).toContain("23.0 mails a week in all");

    await fireEvent.click(view.getByRole("button", { name: "12 weeks" }));
    expect(labels()).toEqual(["broken", "fading", "busy"]);
    expect(rows()[1]!.textContent).toContain("30.0");
  });

  test("a mailbox in its first week shows a count, not an average, and links to its page", () => {
    const { rows } = list([[account("fresh"), activity({ status: "unread", lastOkAt: null, periods: { "4w": period(2, null), "12w": period(2, null), "1y": period(2, null) } })]]);
    expect(rows()[0]!.textContent).toContain("2 so far");
    expect(rows()[0]!.textContent).toContain("Not read yet");
    expect(within(rows()[0]!).getByRole("link", { name: "Details of fresh" }).getAttribute("href")).toBe("/settings/email-accounts/fresh");
  });

  test("says what each mailbox is used for in its own column, with nothing but the name beside the name", () => {
    const { view, rows } = list([
      [account("a", { authKind: "google" }), activity(busy)],
      [account("b", { kind: "spam", authKind: "microsoft" }), activity(fading)],
    ]);
    const headers = within(view.getByRole("table")).getAllByRole("columnheader").map((th) => th.textContent!.trim());
    expect(headers.slice(0, 3)).toEqual(["Account", "Used for", "Status"]);
    expect(headers).not.toContain("Last mail");
    const cells = rows().map((row) => within(row).getAllByRole("cell").slice(0, 2).map((td) => td.textContent!.trim()));
    expect(cells.map(([name]) => name!.replace(/\s+/g, " "))).toEqual(["a a@example.org", "b b@example.org"]);
    expect(cells.map(([, kind]) => kind)).toEqual(["Personal", "Spam"]);
  });

  test("only a dead grant offers Reconnect, posting to its provider's sign-in", () => {
    const { rows } = list([
      [account("work", { authKind: "google", oauthError: "invalid_grant" }), activity({ status: "reconnect" })],
      [account("fine", { authKind: "google" }), activity()],
    ]);
    expect(rows()[0]!.textContent).toContain("Reconnect needed");
    const form = within(rows()[0]!).getByRole("button", { name: "Reconnect" }).closest("form")!;
    expect(form.getAttribute("action")).toBe("/settings/email-accounts/oauth/google/start");
    expect(form.querySelector<HTMLInputElement>("[name=reconnect]")!.value).toBe("work");
    expect(within(rows()[1]!).queryByRole("button", { name: "Reconnect" })).toBeNull();
  });

  test("a mailbox that is switched off comes last, says since when, and asks for nothing", () => {
    const { rows, labels } = list([
      [account("paused", { authKind: "google", oauthError: "invalid_grant", disabledAt: "2026-03-05T12:00:00Z" }), activity({ ...busy, status: "off" })],
      [account("fading"), activity(fading)],
    ]);
    expect(labels()).toEqual(["fading", "paused"]);
    expect(rows()[1]!.textContent).toContain("Not read since 05 Mar 2026");
    expect(within(rows()[1]!).queryByRole("button", { name: "Reconnect" })).toBeNull();
  });
});

describe("the detail page", () => {
  const detail = (accountOver: Record<string, unknown> = {}, activityOver: Partial<MailboxActivity> = {}) =>
    render(DetailPage, { props: { data: { account: account("box", accountOver), activity: activity(activityOver), senders: [] }, form: null } as never });
  const field = (view: ReturnType<typeof detail>, name: string) => within(view.getByRole("group", { name }));

  test("opens as a page to read: every value, no input, and never a password", () => {
    const view = detail({ folder: "News", ignore: ["noise@example.org"], customInstructions: "Be brief" });
    const text = view.container.textContent!;
    for (const value of ["box@example.org", "imap.example.org", "News", "noise@example.org", "Be brief", "Saved, never shown"]) expect(text).toContain(value);
    expect(view.container.querySelectorAll("input:not([type=hidden]), textarea, select")).toHaveLength(0);
  });

  test("editing one field posts only that field, and Cancel or Escape puts the value back", async () => {
    const view = detail({ folder: "News" });
    await fireEvent.click(field(view, "Folder").getByRole("button", { name: "Edit Folder" }));
    await tick();
    const input = view.container.querySelector<HTMLInputElement>("input[name=folder]")!;
    expect(input.value).toBe("News");
    expect(document.activeElement).toBe(input);
    expect([...new FormData(input.form!).keys()]).toEqual(["folder"]);
    expect(input.form!.getAttribute("action")).toBe("?/update");
    expect(view.container.querySelectorAll("input:not([type=hidden]), textarea")).toHaveLength(1);

    await fireEvent.keyDown(input, { key: "Escape" });
    await tick();
    expect(view.container.querySelector("input[name=folder]")).toBeNull();
    expect(field(view, "Folder").getByText("News")).toBeDefined();
  });

  test("a refused save stays open with its reason and the typed value, a good one closes", async () => {
    const view = detail();
    await fireEvent.click(field(view, "IMAP host").getByRole("button", { name: "Edit IMAP host" }));
    await tick();
    const input = view.container.querySelector<HTMLInputElement>("input[name=host]")!;
    await fireEvent.input(input, { target: { value: "typed.example.org" } });
    await submitEnhanced(input.form!, { type: "failure", status: 400, data: { error: "That mailbox is already connected." } });
    await tick();
    expect(field(view, "IMAP host").getByRole("alert").textContent).toContain("already connected");
    expect(input.value).toBe("typed.example.org");

    await submitEnhanced(input.form!, { type: "success", status: 200, data: { ok: true } });
    await tick();
    expect(view.container.querySelector("input[name=host]")).toBeNull();
  });

  test("what the account is used for is a select that explains the choice being made and posts only itself", async () => {
    const view = detail({ kind: "work" });
    expect(field(view, "Used for").getByText("Work account")).toBeDefined();
    await fireEvent.click(field(view, "Used for").getByRole("button", { name: "Edit Used for" }));
    await tick();
    const select = view.container.querySelector<HTMLSelectElement>("select[name=kind]")!;
    expect(select.value).toBe("work");
    expect([...select.options].map((option) => option.value)).toEqual(["personal", "work", "news", "spam"]);
    expect(select.form!.textContent).toContain("judged as work");

    await fireEvent.input(select, { target: { value: "spam" } });
    await fireEvent.change(select, { target: { value: "spam" } });
    await tick();
    expect(select.value).toBe("spam");
    expect(select.form!.textContent).toContain("sign-ups you do not trust");
    expect([...new FormData(select.form!).entries()]).toEqual([["kind", "spam"]]);
  });

  test("an OAuth mailbox has no user, host or password to edit, and a dead grant asks to reconnect once", () => {
    const view = detail({ authKind: "microsoft", oauthError: "invalid_grant" }, { status: "reconnect" });
    for (const name of ["Edit User", "Edit IMAP host", "Edit Password"]) expect(view.queryByRole("button", { name })).toBeNull();
    expect(view.getByRole("button", { name: "Edit Folder" })).toBeDefined();
    expect(view.getByRole("alert").textContent).toContain("Microsoft no longer lets PIDRA read this mailbox (invalid_grant)");
    expect(view.getAllByRole("button", { name: "Reconnect with Microsoft" })).toHaveLength(1);
  });

  test("a failed read says why, and points at the password only when the login was the problem", () => {
    const failed = (kind: "auth" | "timeout") => {
      const view = detail({}, { status: "failed", failure: { kind, detail: "raw reason" } });
      const text = view.getByRole("alert").textContent!;
      cleanup();
      return text;
    };
    expect(failed("auth")).toContain("imap.example.org rejected the login");
    expect(failed("auth")).toContain("Check the user and the password");
    expect(failed("timeout")).toContain("raw reason");
    expect(failed("timeout")).not.toContain("Check the user");
  });

  test("the switch posts the state it leads to, and a mailbox that is off shows since when instead of its last failure", async () => {
    const on = detail();
    const toggle = on.getByRole("switch", { name: "Read this mailbox" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    const form = toggle.closest("form")!;
    expect(form.getAttribute("action")).toBe("?/setEnabled");
    expect([...new FormData(form).entries()]).toEqual([["enabled", "false"]]);
    await submitEnhanced(form, { type: "failure", status: 400, data: { error: "No." } });
    await tick();
    expect((toggle as HTMLButtonElement).disabled).toBe(false);
    cleanup();

    const off = detail({ disabledAt: "2026-03-05T12:00:00Z" }, { status: "off", failure: { kind: "auth", detail: "raw reason" } });
    const back = off.getByRole("switch", { name: "Read this mailbox" });
    expect(back.getAttribute("aria-checked")).toBe("false");
    expect([...new FormData(back.closest("form")!).entries()]).toEqual([["enabled", "true"]]);
    expect(off.container.textContent).toContain("Off since 05 Mar 2026");
    expect(off.queryByRole("alert")).toBeNull();
  });
});

test("the average ignores time before the mailbox was known and needs a full week", () => {
  const now = Date.now();
  expect(perWeek(8, 4, ago(300), now)).toBe(2);
  expect(perWeek(8, 52, ago(14), now)).toBeCloseTo(4, 3);
  expect(perWeek(8, 4, ago(6), now)).toBeNull();
  expect(perWeek(0, 4, null, now)).toBeNull();
  expect([fmtRate(0), fmtRate(0.02), fmtRate(78.75), fmtRate(1234.5), fmtRate(null)]).toEqual(["0.0", "<0.1", "78.8", "1,234.5", "-"]);
});

test("a failure counts until the account changes", () => {
  const failed = { at: ago(1), ok: false };
  expect(mailboxStatus({ disabled: false, oauthError: null, updatedAt: ago(2), lastAttempt: failed })).toBe("failed");
  expect(mailboxStatus({ disabled: false, oauthError: null, updatedAt: ago(0.5), lastAttempt: failed })).toBe("changed");
  expect(mailboxStatus({ disabled: false, oauthError: "invalid_grant", updatedAt: ago(0.5), lastAttempt: { at: ago(1), ok: true } })).toBe("reconnect");
  expect(mailboxStatus({ disabled: false, oauthError: null, updatedAt: null, lastAttempt: null })).toBe("unread");
  expect(mailboxStatus({ disabled: true, oauthError: "invalid_grant", updatedAt: null, lastAttempt: failed })).toBe("off");
});
