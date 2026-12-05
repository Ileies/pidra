// Migration 0014: passkey id -> account, account directory and account creation, all through
// execute-only functions. The Web login reads no auth table and cannot be fooled by session GUCs.
import { afterAll, expect, test } from "bun:test";
import { SQL } from "bun";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";
import { requireTenantId } from "../src/db/tenant-id";
import { createTenantAppRole } from "./fixtures/tenant-app-role";

const adminUrl = process.env.PIDRA_TEST_DATABASE_URL;
if (!adminUrl) throw new Error("Run with bun run test:db");
const db = await createLegacyDatabase(adminUrl);
afterAll(db.close);
const [a, b, gone] = Array.from({ length: 3 }, () => requireTenantId(crypto.randomUUID()));
const owner = { id: a, email: "alpha@example.test" };
const migrations = await readMigrations();
const sessionRoles = await makeFixtureSessionRoles(db.sql);
await runMigrations(db.sql, migrations, { through: 1 });
await db.sql.unsafe("INSERT INTO users (id,email,email_verified_at,role,status) VALUES ($1,$2,now(),'admin','active')", [a, owner.email]);
await runMigrations(db.sql, migrations, { through: 14, owner, enforce: true, sessionRoles });
await db.sql.unsafe("INSERT INTO users (id,email,email_verified_at,status) VALUES ($1,'beta@example.test',now(),'active'),"
  + "($2,'gone@example.test',now(),'active')", [b, gone]);
await db.sql.unsafe("UPDATE users SET deleted_at = now() WHERE id = $1", [gone]);
await db.sql.unsafe("INSERT INTO auth_credentials (user_id,credential_id,rp_id,public_key) VALUES "
  + "($1,'cred-alpha','example.test','k1'),($2,'cred-beta','example.test','k2'),"
  + "($2,'cred-beta-other-rp','other.test','k3'),($3,'cred-gone','example.test','k4')", [a, b, gone]);

const app = await createTenantAppRole(db, {});
await db.sql.unsafe("GRANT " + sessionRoles.execute + " TO " + app.role + " WITH INHERIT TRUE, SET FALSE");
const rawApp = new SQL(app.url);
afterAll(() => rawApp.close());

const resolve = (id: unknown, rp = "example.test") =>
  rawApp.unsafe("SELECT user_id FROM pidra_auth.resolve_credential($1::text,$2::text)", [id, rp]);

test("a passkey id resolves to exactly its active account and relying party", async () => {
  expect((await resolve("cred-alpha")).map((r) => r.user_id)).toEqual([a]);
  expect((await resolve("cred-beta")).map((r) => r.user_id)).toEqual([b]);
  expect((await resolve("cred-beta-other-rp", "other.test")).map((r) => r.user_id)).toEqual([b]);
  for (const miss of [await resolve("cred-beta-other-rp"), await resolve("cred-alpha", "other.test"), await resolve("cred-gone"),
    await resolve("unknown"), await resolve("cred-alpha\n"), await resolve("cred alpha"), await resolve(""),
    await resolve("a".repeat(1365)), await resolve(null)]) expect(miss).toHaveLength(0);
});

test("a suspended or unverified account no longer resolves", async () => {
  await db.sql.unsafe("UPDATE users SET status='suspended' WHERE id=$1", [b]);
  try { expect(await resolve("cred-beta")).toHaveLength(0); }
  finally { await db.sql.unsafe("UPDATE users SET status='active' WHERE id=$1", [b]); }
  await db.sql.unsafe("UPDATE users SET email_verified_at=NULL WHERE id=$1", [b]);
  try { expect(await resolve("cred-beta")).toHaveLength(0); }
  finally { await db.sql.unsafe("UPDATE users SET email_verified_at=now() WHERE id=$1", [b]); }
});

test("the Web login still reads no table and session GUCs cannot steer a lookup", async () => {
  for (const table of ["auth_credentials", "users", "beta_access_grants"]) {
    await expect((async () => { await rawApp.unsafe("SELECT * FROM public." + table); })()).rejects.toMatchObject({ errno: "42501" });
  }
  await rawApp.begin(async (tx) => {
    await tx.unsafe("SELECT set_config('pidra.credential_lookup_id',$1,true),set_config('pidra.directory_lookup','on',true),"
      + "set_config('app.user_id',$2,true)", ["cred-beta", b]);
    const rows = await tx.unsafe("SELECT user_id FROM pidra_auth.resolve_credential($1::text,$2::text)", ["cred-alpha", "example.test"]);
    expect(rows.map((r) => r.user_id)).toEqual([a]);
    expect(await tx.unsafe("SELECT * FROM pidra_auth.resolve_credential($1::text,$2::text)", ["unknown", "example.test"])).toHaveLength(0);
  });
  const [authority] = await db.sql.unsafe("SELECT bool_and(p.prosecdef) AS definer, bool_and(NOT r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolbypassrls) AS isolated, "
    + "bool_and(r.rolname = $1) AS definer_owned, bool_and(NOT has_function_privilege('public', p.oid, 'EXECUTE')) AS closed, "
    + "bool_and(has_function_privilege($2, p.oid, 'EXECUTE')) AS runnable "
    + "FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_roles r ON r.oid = p.proowner JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace "
    + "WHERE n.nspname = 'pidra_auth'", [sessionRoles.definer, app.role]);
  expect(authority).toEqual({ definer: true, isolated: true, definer_owned: true, closed: true, runnable: true });
});

test("find_account and list_accounts show state without any credential material", async () => {
  const found = await rawApp.unsafe("SELECT * FROM pidra_auth.find_account($1::text)", ["BETA@Example.test"]);
  expect(found).toEqual([{ user_id: b, role: "user", status: "active" }]);
  expect(await rawApp.unsafe("SELECT * FROM pidra_auth.find_account($1::text)", ["gone@example.test"])).toHaveLength(0);
  expect(await rawApp.unsafe("SELECT * FROM pidra_auth.find_account($1::text)", ["nobody@example.test"])).toHaveLength(0);
  const listed = await rawApp.unsafe("SELECT * FROM pidra_auth.list_accounts()");
  expect(listed.map((r) => r.email)).toEqual(["alpha@example.test", "beta@example.test"]);
  expect(Object.keys(listed[0]).sort()).toEqual(["created_at", "email", "has_passkey", "invite_pending", "role", "status", "user_id"]);
  expect(listed.map((r) => r.has_passkey)).toEqual([true, true]);
});

test("create_account makes a verified reader, never an admin, and refuses bad or duplicate addresses", async () => {
  const [created] = await rawApp.unsafe("SELECT pidra_auth.create_account($1::text) AS id", ["New.Reader@example.test"]);
  const [row] = await db.sql.unsafe("SELECT email,role,status,email_verified_at IS NOT NULL AS verified FROM users WHERE id=$1", [created.id]);
  expect(row).toEqual({ email: "New.Reader@example.test", role: "user", status: "active", verified: true });
  await expect(rawApp.unsafe("SELECT pidra_auth.create_account($1::text)", ["new.reader@EXAMPLE.test"])).rejects.toMatchObject({ errno: "23505" });
  for (const bad of ["", "no-at-sign", "two@@example.test", "spaces in@example.test", "x@nodot"]) {
    await expect(rawApp.unsafe("SELECT pidra_auth.create_account($1::text)", [bad])).rejects.toBeDefined();
  }
  const listed = await rawApp.unsafe("SELECT email, has_passkey, invite_pending FROM pidra_auth.list_accounts() WHERE email = $1", ["New.Reader@example.test"]);
  expect(listed).toEqual([{ email: "New.Reader@example.test", has_passkey: false, invite_pending: false }]);
  await expect(rawApp.unsafe("INSERT INTO public.users (email) VALUES ('direct@example.test')")).rejects.toMatchObject({ errno: "42501" });
});

test("a pending invite shows in the directory and stops once used", async () => {
  await db.sql.unsafe("INSERT INTO beta_access_grants (user_id,digest,kind,expires_at) VALUES ($1,$2,'invite',now()+interval '1 day')", [b, "a".repeat(64)]);
  const pending = () => rawApp.unsafe("SELECT invite_pending FROM pidra_auth.list_accounts() WHERE user_id = $1", [b]);
  expect(await pending()).toEqual([{ invite_pending: true }]);
  await db.sql.unsafe("UPDATE beta_access_grants SET used_at = now() WHERE user_id = $1", [b]);
  expect(await pending()).toEqual([{ invite_pending: false }]);
});
