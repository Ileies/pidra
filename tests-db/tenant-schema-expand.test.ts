// Test the fresh Drizzle-export path independently of the SQL migration rehearsal: the exported schema
// has the migrated owner columns, so a row can never be unowned and nothing is shared by default.
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sql";
import { users, notes, promptVersions } from "../src/db/schema";
import { LEGACY_TENANT_TABLES, SCOPED_TENANT_TABLES } from "../src/db/tenant-catalog";
import { BRIDGE_OWNER_ID, useTestDatabase } from "./fixtures/database";

const { sql } = await useTestDatabase();
const orm = drizzle({ client: sql });
const attempt = async (q: PromiseLike<unknown>) => { await q; };

const owned: string[] = [...LEGACY_TENANT_TABLES].sort();
const scoped = new Set<string>(SCOPED_TENANT_TABLES);
const allOwned = [...owned, ...scoped].sort();

test("every owned table requires an owner; only the migrated legacy tables default it from the session's app.user_id", async () => {
  expect(owned).toHaveLength(38);
  expect(owned).toContain("prompt_versions");
  const columns = await sql<{ table_name: string; udt_name: string; is_nullable: string; column_default: string | null }[]>`
    SELECT table_name, udt_name, is_nullable, column_default
    FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'user_id'
    ORDER BY table_name`;
  expect(columns.map((r) => r.table_name)).toEqual(allOwned);
  for (const column of columns) {
    // A literal user id is never a default: the only default is the session setting, so a session without one fails closed.
    expect([column.udt_name, column.is_nullable, column.column_default === null]).toEqual(["uuid", "NO", scoped.has(column.table_name)]);
    if (!scoped.has(column.table_name)) expect(column.column_default).toMatch(/^\(NULLIF\(current_setting\('app\.user_id'::text, true\), ''::text\)\)::uuid$/);
  }
  const fks = await sql<{ name: string; conname: string; confdeltype: string; convalidated: boolean }[]>`
    SELECT c.conrelid::regclass::text AS name, c.conname, c.confdeltype, c.convalidated
    FROM pg_constraint c
    WHERE c.contype = 'f' AND c.confrelid = 'public.users'::regclass ORDER BY name`;
  expect(fks.map((r) => [r.name, r.conname, r.confdeltype, r.convalidated]))
    .toEqual(allOwned.map((name) => [name, name + "_user_id_users_id_fkey", "a", true]));
  const indexes = await sql<{ name: string; indexname: string }[]>`
    SELECT tablename AS name, indexname FROM pg_indexes
    WHERE schemaname = 'public' AND right(indexname,12) = '_user_id_idx' ORDER BY name`;
  expect(indexes.map((r) => [r.name, r.indexname])).toEqual(owned.map((name) => [name, name + "_user_id_idx"]));
});

test("new identities are unverified and unprivileged; schema enforces status, role and case-insensitive email uniqueness", async () => {
  const [user] = await orm.insert(users).values({ email: "alpha@example.test" }).returning();
  expect(user.id).toMatch(/^[\da-f-]{36}$/);
  expect([user.role, user.status, user.emailVerifiedAt]).toEqual(["user", "active", null]);
  await expect(attempt(sql`INSERT INTO users (email) VALUES ('ALPHA@example.test')`)).rejects.toThrow(/users_email_lower_uq/);
  await expect(attempt(sql`UPDATE users SET role = 'unexpected' WHERE id = ${user.id}`)).rejects.toThrow(/users_role_check/);
  await expect(attempt(sql`UPDATE users SET status = 'unexpected' WHERE id = ${user.id}`)).rejects.toThrow(/users_status_check/);
});

test("an explicit owner wins; an insert without one takes the session owner and can never be ownerless", async () => {
  const [owner] = await orm.insert(users).values({ email: "owner@example.test" }).returning();
  const [assigned, legacy] = await orm.insert(notes).values([
    { userId: owner.id, content: "assigned fixture", scope: "personal" },
    { content: "legacy fixture", scope: "personal" },
  ]).returning({ userId: notes.userId });
  expect(assigned.userId).toBe(owner.id);
  expect(legacy.userId).toBe(BRIDGE_OWNER_ID);
  await expect(attempt(sql`INSERT INTO notes (user_id, content, scope) VALUES (NULL, 'ownerless', 'personal')`)).rejects.toThrow(/user_id/);
  await expect(attempt(sql`DELETE FROM users WHERE id = ${owner.id}`)).rejects.toThrow(/notes_user_id_users_id_fkey/);
});

test("a session without app.user_id cannot insert into a legacy table", async () => {
  const bare = await sql.reserve();
  try {
    await bare`SET app.user_id = ''`;
    await expect(attempt(bare`INSERT INTO prompt_versions (version, section, prompt_text) VALUES (1, 'fixture', 'x')`)).rejects.toThrow(/user_id/);
  } finally { bare.release(); }
});

test("historical prompts belong to the session owner, not to a freshly created identity", async () => {
  const [legacy] = await orm.insert(promptVersions).values({
    version: 1, section: "fixture", promptText: "old fixture prompt",
  }).returning();
  const [fresh] = await orm.insert(users).values({ email: "fresh@example.test" }).returning();
  expect(legacy.userId).toBe(BRIDGE_OWNER_ID);
  const freshRows = await sql`SELECT id FROM prompt_versions WHERE user_id = ${fresh.id}`;
  expect(freshRows).toHaveLength(0);
});
