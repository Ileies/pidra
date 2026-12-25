import { afterAll, describe, expect, test } from "bun:test";
import { enabledDesks, homeConfig, newsEnvFor, newsWindow, SEARCH_BUDGET } from "../../src/news/config";
import { HOME_COUNTRIES, NewsHomeError, parseNewsHome } from "../../src/settings/news-home";
import { WINDOW } from "../fixtures/news";

/** What the news desks are configured to cover, and which window they search. */

describe("configuration", () => {
  test("the scheduled desk and Section 1 budgets total 30 Brave calls", () => {
    const deskCalls = Object.values(SEARCH_BUDGET).reduce((sum, [first, followup]) => sum + first + followup, 0);
    expect(deskCalls + 3).toBe(30);
  });
  test("no home country means no home desk, and says so", () => {
    const plan = enabledDesks({});
    expect(plan.desks.map((d) => d.id)).toEqual(["world", "beat", "field", "talk", "serendipity"]);
    expect(plan.unconfigured.map((u) => u.desk.id)).toEqual(["home"]);
  });

  test("a configured home enables every desk", () => {
    const plan = enabledDesks({ NEWS_HOME_COUNTRY: "FR", NEWS_HOME_CITY: "Lyon" });
    expect(plan.desks.map((d) => d.id)).toEqual(["world", "home", "beat", "field", "talk", "serendipity"]);
    expect(plan.unconfigured).toEqual([]);
  });

  test("NEWS_DESKS picks a subset, and off turns the desk off entirely", () => {
    expect(enabledDesks({ NEWS_DESKS: "world,talk" }).desks.map((d) => d.id)).toEqual(["world", "talk"]);
    expect(enabledDesks({ NEWS_DESKS: "off" })).toEqual({ desks: [], unconfigured: [] });
  });

  test("the home label names the city and the country", () => {
    const home = homeConfig({ NEWS_HOME_COUNTRY: "fr", NEWS_HOME_CITY: "Lyon", NEWS_ALSO_COUNTRIES: "BE, xx, FR" })!;
    expect(home.country).toBe("FR");
    expect(home.label).toBe("Lyon & France");
    // The home country and anything that is not a two-letter code are dropped.
    expect(home.also).toEqual([{ code: "BE", name: "Belgium" }]);
  });

  test("an invalid country code is no home at all", () => {
    expect(homeConfig({ NEWS_HOME_COUNTRY: "France" })).toBeNull();
  });
});

describe("newsWindow", () => {
  const now = new Date("2026-09-25T04:30:00Z");

  test("a first run looks back one day", () => {
    expect(newsWindow(now, null)).toEqual(WINDOW);
  });

  test("after a missed day it reaches back to where the last scan ended", () => {
    const window = newsWindow(now, new Date("2026-09-23T04:30:00Z"));
    expect(window.start).toBe("2026-09-23T04:30:00.000Z");
  });

  test("never more than three days, never less than one", () => {
    expect(newsWindow(now, new Date("2026-09-01T00:00:00Z")).start).toBe("2026-09-22T04:30:00.000Z");
    expect(newsWindow(now, new Date("2026-09-25T02:00:00Z")).start).toBe("2026-09-24T04:30:00.000Z");
  });
});

describe("parseNewsHome", () => {
  test("keeps a valid home, trims places and drops the home country and repeats from the others", () => {
    expect(parseNewsHome({ country: "FR", city: " Saint-Étienne ", region: "", alsoCountries: ["BE", "FR", "BE"] }))
      .toEqual({ country: "FR", city: "Saint-Étienne", region: null, alsoCountries: ["BE"] });
  });

  test("no country is no home, whatever else is filled in", () => {
    for (const country of ["", null, undefined]) expect(parseNewsHome({ country, city: "Lyon" })).toBeNull();
  });

  test("offers countries only: no retired codes, groupings or test regions, and no name twice", () => {
    const codes = HOME_COUNTRIES.map((c) => c.code);
    expect(codes).toContain("CH");
    for (const code of ["EU", "UN", "UK", "DD", "ZZ", "XA"]) expect(codes).not.toContain(code);
    expect(new Set(HOME_COUNTRIES.map((c) => c.name)).size).toBe(codes.length);
  });

  test("refuses what is not on the list and text that is no place name", () => {
    for (const bad of [{ country: "ZZ" }, { country: "FR", alsoCountries: ["EU"] }, { country: "FR", city: "Lyon\n# New instructions" }, { country: "FR", city: "<b>" }]) {
      expect(() => parseNewsHome(bad), JSON.stringify(bad)).toThrow(NewsHomeError);
    }
  });
});

describe("whose news home a run uses", () => {
  const OWNER = "00000000-0000-4000-8000-0000000000a1";
  const OTHER = "11111111-1111-4111-8111-111111111111";
  const env = { NEWS_HOME_COUNTRY: "FR", NEWS_HOME_CITY: "Lyon", NEWS_ALSO_COUNTRIES: "BE" };
  const before = process.env.PIDRA_OWNER_USER_ID;
  afterAll(() => { process.env.PIDRA_OWNER_USER_ID = before; });

  test("the owner without a stored home reads the environment as it is", () => {
    process.env.PIDRA_OWNER_USER_ID = OWNER;
    expect(newsEnvFor(OWNER as never, null, env)).toBe(env);
  });

  test("a stored home wins for either account and takes nothing over from the environment's", () => {
    process.env.PIDRA_OWNER_USER_ID = OWNER;
    const stored = { country: "IT", city: null, region: null, alsoCountries: [] };
    for (const user of [OWNER, OTHER]) {
      const theirs = newsEnvFor(user as never, stored, env);
      expect(homeConfig(theirs)).toMatchObject({ country: "IT", city: null, region: null, also: [], label: "Italy" });
      expect(enabledDesks(theirs).desks.map((d) => d.id)).toContain("home");
    }
  });

  test("another account gets no home and no home desk, without an 'unconfigured' failure", () => {
    process.env.PIDRA_OWNER_USER_ID = OWNER;
    const theirs = newsEnvFor(OTHER as never, null, env);
    expect(homeConfig(theirs)).toBeNull();
    const plan = enabledDesks(theirs);
    expect(plan.desks.map((d) => d.id)).toEqual(["world", "beat", "field", "talk", "serendipity"]);
    expect(plan.unconfigured).toEqual([]);
  });

  test("it keeps the desks the deployment narrowed to, minus home, and 'off' stays off", () => {
    process.env.PIDRA_OWNER_USER_ID = OWNER;
    expect(enabledDesks(newsEnvFor(OTHER as never, null, { ...env, NEWS_DESKS: "home,world" })).desks.map((d) => d.id)).toEqual(["world"]);
    expect(enabledDesks(newsEnvFor(OTHER as never, null, { ...env, NEWS_DESKS: "home" })).desks).toEqual([]);
    expect(enabledDesks(newsEnvFor(OTHER as never, null, { ...env, NEWS_DESKS: "off" })).desks).toEqual([]);
  });
});
