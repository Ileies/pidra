// The Brave key field on /settings: `/api/settings/brave-key` stores it encrypted for the signed-in account,
// never sends it back, and the pipeline (src/search/account-key.ts) finds it with the same scope.
import { beforeEach, expect, test } from "bun:test";
import { requireTenantId } from "../src/db/tenant-id";
import { makeEvent, setPrivateEnv } from "./fixtures/dashboard";
import { addAccount, BRIDGE_OWNER_ID, superuserSql, useTestDatabase } from "./fixtures/database";

const database = await useTestDatabase();
setPrivateEnv();
const su = superuserSql(database);
const owner = requireTenantId(BRIDGE_OWNER_ID);
const other = requireTenantId(crypto.randomUUID());
await addAccount(database, other, "other@example.test");
const route = await import("../dashboard/src/routes/api/settings/brave-key/+server");
const { loadSettings, saveLanguages } = await import("../dashboard/src/lib/server/settings");
const { hasBraveKey } = await import("../src/search/account-key");

const KEY = "BSAsyntheticKey0123456789";
const read = async (user: string) => (await route.GET(makeEvent({ session: { id: "s", user } }) as any)).text();
const put = async (user: string, json: unknown) => {
  const res = await route.PUT(makeEvent({ method: "PUT", json, session: { id: "s", user } }) as any);
  return { status: res.status, body: await res.text() };
};

beforeEach(async () => { await su`truncate user_settings`; });

test("a saved key is encrypted, never sent back, and belongs to its account only", async () => {
  await saveLanguages(other, { contentLanguage: "de" });
  expect(await read(other)).toBe('{"stored":false}');
  expect(await put(other, { key: `  ${KEY} ` })).toEqual({ status: 200, body: '{"stored":true}' });
  expect(await read(other)).toBe('{"stored":true}');
  const [row] = await su`select brave_api_key from user_settings where user_id = ${other}`;
  expect(row.brave_api_key).not.toContain(KEY);
  expect([await hasBraveKey(other), await hasBraveKey(owner)]).toEqual([true, false]);
  expect(await read(owner)).toBe('{"stored":false}');
  expect(await loadSettings(other)).toMatchObject({ contentLanguage: "de" });
});

test("an empty key removes it; anything that cannot be a key is a 400 that changes nothing", async () => {
  await put(other, { key: KEY });
  for (const bad of [{}, { key: null }, { key: 5 }, { key: "short" }, { key: "has a space in the middle" }, { key: `${KEY}\r\nX-Other: 1` }, { key: "x".repeat(201) }]) {
    expect((await put(other, bad)).status, JSON.stringify(bad)).toBe(400);
  }
  expect(await hasBraveKey(other)).toBe(true);
  expect(await put(other, { key: "" })).toEqual({ status: 200, body: '{"stored":false}' });
  expect(await hasBraveKey(other)).toBe(false);
});
