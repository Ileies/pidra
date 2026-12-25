// A brand-new account (nothing in any table) opening every page: each server load and each GET the
// pages and the offline mirror depend on must answer with empty, valid data, never throw or 404, and
// the welcome checklist must start at zero. Real SQL, the bridge is a stubbed `fetch` that is down.
import { afterAll, describe, expect, test } from "bun:test";
import { makeEvent, setPrivateEnv } from "./fixtures/dashboard";
import { addAccount, useTestDatabase } from "./fixtures/database";

const database = await useTestDatabase();
setPrivateEnv();
const FRESH = "55555555-5555-4555-8555-555555555555";
await addAccount(database, FRESH, "fresh@example.test");

const realFetch = globalThis.fetch;
globalThis.fetch = (async () => { throw new Error("connect ECONNREFUSED"); }) as unknown as typeof fetch;
afterAll(() => { globalThis.fetch = realFetch; });

const event = (path: string, params: Record<string, string> = {}) =>
  makeEvent({ method: "GET", path, params, session: { id: "s", user: FRESH } }) as any;
const page = (route: string) => import(`../dashboard/src/routes/${route}/+page.server`);
const endpoint = (route: string) => import(`../dashboard/src/routes/${route}/+server`);

describe("every server-loaded page", () => {
  const PAGES: [string, string, Record<string, string>][] = [
    ["sources", "/sources", {}],
    ["runs", "/runs", {}],
    ["questions", "/questions", {}],
    ["questions/closed", "/questions/closed", {}],
    ["skills", "/skills", {}],
    ["skills/executions", "/skills/executions", {}],
    ["chat", "/chat", {}],
    ["[date]/triage", "/2026-10-05/triage", { date: "2026-10-05" }],
    ["settings/email-accounts", "/settings/email-accounts", {}],
    ["settings/newsletters", "/settings/newsletters", {}],
    ["settings/newsletters/rules", "/settings/newsletters/rules", {}],
    ["welcome", "/welcome", {}],
  ];

  test.each(PAGES)("%s loads for an account with no data and serialises", async (route, path, params) => {
    const result = await (await page(route)).load(event(path, params));
    expect(() => JSON.stringify(result)).not.toThrow();
    // No list on the page may carry rows that this account never created.
    for (const [key, value] of Object.entries(result as Record<string, unknown>)) {
      if (Array.isArray(value) && key !== "skills") expect([key, value]).toEqual([key, []]);
    }
  });

  test.each(["runs/[id]", "settings/email-accounts/[id]"])("%s answers 404 for an id the account does not have, and for one that is no id", async (route) => {
    for (const id of ["66666666-6666-4666-8666-666666666666", "x"]) {
      await expect((await page(route)).load(event(`/${route.replace("[id]", id)}`, { id }))).rejects.toMatchObject({ status: 404 });
    }
  });

  test("the welcome checklist starts at zero and offers no feed as added", async () => {
    const data = await (await page("welcome")).load(event("/welcome"));
    expect(data).toEqual({
      state: { languageChosen: false, emailAccounts: 0, feeds: 0, questions: 0, openQuestions: 0, reports: 0, joinedAt: null },
      contentLanguage: "en",
      addedFeeds: [],
      rss: true,
      assistant: true,
    });
  });
});

describe("what the client pages and the offline mirror read", () => {
  test("badges, account and settings answer for an empty account", async () => {
    const badges = (await (await (await endpoint("api/nav-badges")).GET(event("/api/nav-badges"))).json()) as { hasPendingQuestions: boolean; navBadges: Record<string, number> };
    expect(badges).toEqual({ hasPendingQuestions: false, navBadges: { "/": 0, "/questions": 0, "/runs": 0, "/skills": 0 } });
    expect(await (await (await endpoint("api/account")).GET(event("/api/account"))).json()).toMatchObject({ email: "fresh@example.test", role: "admin", package: { id: "news" } });
    expect(await (await (await endpoint("api/settings")).GET(event("/api/settings"))).json()).toMatchObject({ contentLanguage: "en" });
  });

  test("the snapshot of an empty account has no rows and is not an error", async () => {
    const res = await (await endpoint("api/offline/snapshot")).GET(event("/api/offline/snapshot"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    for (const [key, value] of Object.entries(body)) {
      if (Array.isArray(value)) expect([key, value.length]).toEqual([key, 0]);
    }
  });
});
