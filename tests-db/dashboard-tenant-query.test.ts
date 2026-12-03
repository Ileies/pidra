// Uses the dashboard's actual postgres.js client as a non-owner against two synthetic users in
// a disposable database. No real session, account, provider, or production schema is required.
import { afterAll, expect, test } from "bun:test";
import { resolve } from "node:path";
import { useTestDatabase } from "./fixtures/database";
import { createUserQuery } from "../dashboard/src/lib/server/tenantQuery";
import { requireTenantId, type TenantId } from "../src/db/tenant-id";

const postgres: typeof import("../dashboard/node_modules/postgres") =
  (await import(Bun.resolveSync("postgres", resolve(import.meta.dir, "../dashboard")))).default;
const { url, sql: admin } = await useTestDatabase({ owner: false });
const a = requireTenantId("00000000-0000-4000-8000-000000000001");
const b = requireTenantId("00000000-0000-4000-8000-000000000002");
const role = `test_scope_${crypto.randomUUID().replaceAll("-", "")}`;
const appUrl = new URL(url);
appUrl.username = role;
await admin.unsafe(`
  CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS;
  CREATE TABLE dashboard_scope_fixture(user_id uuid NOT NULL, label text NOT NULL);
  INSERT INTO dashboard_scope_fixture VALUES ('${a}', 'alpha'), ('${b}', 'beta');
  ALTER TABLE dashboard_scope_fixture ENABLE ROW LEVEL SECURITY;
  ALTER TABLE dashboard_scope_fixture FORCE ROW LEVEL SECURITY;
  CREATE POLICY reader_only ON dashboard_scope_fixture
    USING (user_id = nullif(current_setting('app.user_id', true),'')::uuid)
    WITH CHECK (user_id = nullif(current_setting('app.user_id', true),'')::uuid);
  GRANT SELECT, INSERT, UPDATE, DELETE ON dashboard_scope_fixture TO ${role};
`);
const pool = postgres(appUrl.href, { max: 1 });
const privileged = postgres(url, { max: 1 });
const userQuery = createUserQuery(() => pool);
afterAll(async () => { await Promise.all([pool.end(), privileged.end()]); });

test("malformed identities and a missing tenant fail before a connection is requested", () => {
  const neverConnect = createUserQuery(() => { throw new Error("unexpected connection"); });
  for (const bad of [null, undefined, "", 42, "not-a-uuid", "00000000-0000-0000-0000-000000000000"]) {
    expect(() => neverConnect(bad as TenantId)).toThrow("identity");
  }
});

test("refuses a superuser rather than silently bypassing the database's RLS backstop", async () => {
  const privilegedQuery = createUserQuery(() => privileged);
  await expect(privilegedQuery(a)`SELECT label FROM dashboard_scope_fixture`).rejects.toThrow("without BYPASSRLS");
});

test("reads only the indicated user, releases the connection, and never leaves tenant context behind", async () => {
  const scope = async () => (await pool`SELECT nullif(current_setting('app.user_id', true),'') AS user_id`)[0].user_id;
  const read = (user: TenantId) => userQuery(user)<{ label: string }>`SELECT label FROM dashboard_scope_fixture`;
  expect(await scope()).toBeNull();
  const [first, second, again] = await Promise.all([read(a), read(b), read(a)]);
  expect([first, second, again]).toEqual([[{ label: "alpha" }], [{ label: "beta" }], [{ label: "alpha" }]]);
  expect(Object.hasOwn(first, "state")).toBe(false); // Driver connection metadata is not exposed.
  expect(await scope()).toBeNull();
});

test("a denied write rolls back and the same pooled connection safely serves the next reader", async () => {
  await expect(userQuery(a)`INSERT INTO dashboard_scope_fixture VALUES (${b}, 'rejected')`).rejects.toMatchObject({ code: "42501" });
  expect(await userQuery(b)<{ label: string }>`SELECT label FROM dashboard_scope_fixture`).toEqual([{ label: "beta" }]);
  expect(await userQuery(a)<{ label: string }>`INSERT INTO dashboard_scope_fixture VALUES (${a}, 'new') RETURNING label`).toEqual([{ label: "new" }]);
});

test("the public dashboard entry point resolves the real pool and forwards only data parameters", async () => {
  // $app/env/private is injected by SvelteKit outside tests; set it to this fixture's runtime role.
  const { setPrivateEnv } = await import("./fixtures/dashboard");
  const original = process.env.DATABASE_URL;
  process.env.DATABASE_URL = appUrl.href;
  setPrivateEnv();
  try {
    const db = await import("../dashboard/src/lib/server/postgres");
    try {
      expect(await db.userQuery(b)<{ label: string }>`
        SELECT label FROM dashboard_scope_fixture WHERE user_id = ${b} AND label = ${"beta"}
      `).toEqual([{ label: "beta" }]);
    } finally { await db.sql().end(); }
  } finally { process.env.DATABASE_URL = original; }
});
