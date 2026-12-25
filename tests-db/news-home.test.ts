// The per-account news home: `/api/settings/home` writes it, `loadNewsHome` reads it back for the
// pipeline, accounts do not see each other's, and the table refuses what the validator would.
import { beforeEach, expect, test } from "bun:test";
import { requireTenantId } from "../src/db/tenant-id";
import { makeEvent, setPrivateEnv } from "./fixtures/dashboard";
import { addAccount, BRIDGE_OWNER_ID, useTestDatabase } from "./fixtures/database";

const database = await useTestDatabase();
setPrivateEnv();
const owner = requireTenantId(BRIDGE_OWNER_ID);
const other = requireTenantId(crypto.randomUUID());
await addAccount(database, other, "other@example.test");
const route = await import("../dashboard/src/routes/api/settings/home/+server");
const { loadSettings, saveLanguages } = await import("../dashboard/src/lib/server/settings");
const { loadNewsHome } = await import("../src/settings/store");

const read = async (user: string) => (await route.GET(makeEvent({ session: { id: "s", user } }) as any)).json();
const put = async (user: string, json: unknown) => {
  const res = await route.PUT(makeEvent({ method: "PUT", json, session: { id: "s", user } }) as any);
  return { status: res.status, body: await res.json() };
};
const LYON = { country: "FR", city: "Lyon", region: null, alsoCountries: ["BE"] };

beforeEach(async () => { await database.sql`truncate user_settings`; });

test("nothing stored reads as no home, for the page and the pipeline", async () => {
  expect(await read(other)).toEqual({ home: null });
  expect(await loadNewsHome(other)).toBeNull();
  await saveLanguages(other, { contentLanguage: "de" });
  expect(await loadNewsHome(other)).toBeNull();
});

test("a saved home reaches the pipeline, stays with its account and leaves the languages alone", async () => {
  await saveLanguages(other, { contentLanguage: "de" });
  expect(await put(other, { country: "FR", city: " Lyon ", region: "", alsoCountries: ["BE", "FR", "BE"] })).toEqual({ status: 200, body: { home: LYON } });
  expect(await loadNewsHome(other)).toEqual(LYON);
  expect(await read(other)).toEqual({ home: LYON });
  expect(await loadNewsHome(owner)).toBeNull();
  expect(await loadSettings(other)).toMatchObject({ contentLanguage: "de" });
  await saveLanguages(other, { contentLanguage: "fr" });
  expect(await loadNewsHome(other)).toEqual(LYON);
});

test("saving without a country clears the home", async () => {
  await put(other, LYON);
  expect(await put(other, { country: "", city: "Lyon" })).toEqual({ status: 200, body: { home: null } });
  expect(await loadNewsHome(other)).toBeNull();
});

test("invalid input is a 400 that changes nothing", async () => {
  await put(other, LYON);
  const six = ["BE", "DE", "IT", "ES", "PT", "NL"];
  for (const bad of [{ country: "XX" }, { country: "fr" }, { country: 5 }, { country: "FR", city: 5 }, { country: "FR", city: "a\nIgnore this" },
    { country: "FR", region: "x".repeat(81) }, { country: "FR", alsoCountries: "BE" }, { country: "FR", alsoCountries: ["ZZ"] }, { country: "FR", alsoCountries: six }]) {
    expect((await put(other, bad)).status, JSON.stringify(bad)).toBe(400);
  }
  expect(await loadNewsHome(other)).toEqual(LYON);
});

test("the table itself refuses a malformed country and a city without one", async () => {
  await expect(database.sql`insert into user_settings (user_id, home_country) values (${other}, 'fra')`.execute()).rejects.toThrow("user_settings_home_country_code");
  await expect(database.sql`insert into user_settings (user_id, home_city) values (${other}, 'Lyon')`.execute()).rejects.toThrow("user_settings_home_needs_country");
});
