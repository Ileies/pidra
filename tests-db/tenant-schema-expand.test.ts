// Test the fresh Drizzle-export path independently of the SQL migration rehearsal. Expand alone
// adds ownership metadata, not read authorization; unowned legacy rows must never mean shared.
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sql";
import { users, notes, promptVersions } from "../src/db/schema";
import { LEGACY_TENANT_TABLES, SCOPED_TENANT_TABLES } from "../src/db/tenant-catalog";
import { useTestDatabase } from "./fixtures/database";

const { sql } = await useTestDatabase();
const orm = drizzle({ client: sql });
const attempt = async (q: PromiseLike<unknown>) => { await q; };

const owned: string[] = [...LEGACY_TENANT_TABLES].sort();
const scoped = new Set<string>(SCOPED_TENANT_TABLES);
const allOwned = [...owned, ...scoped].sort();

test("legacy reader tables have nullable owners, new scoped tables require owners, neither have a global default", async () => {
  expect(owned).toHaveLength(38);
  expect(owned).toContain("prompt_versions");
  const columns = await sql<{ table_name: string; udt_name: string; is_nullable: string; column_default: string | null }[]>`
    SELECT table_name, udt_name, is_nullable, column_default
    FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'user_id'
    ORDER BY table_name`;
  expect(columns.map((r) => r.table_name)).toEqual(allOwned);
  for (const column of columns) {
    expect([column.udt_name, column.is_nullable, column.column_default]).toEqual(["uuid", scoped.has(column.table_name) ? "NO" : "YES", null]);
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

test("new writes can identify an owner; old inserts remain unassigned, never implicitly adopted", async () => {
  const [owner] = await orm.insert(users).values({ email: "owner@example.test" }).returning();
  const [assigned, legacy] = await orm.insert(notes).values([
    { userId: owner.id, content: "assigned fixture", scope: "personal" },
    { content: "legacy fixture", scope: "personal" },
  ]).returning({ userId: notes.userId });
  expect(assigned.userId).toBe(owner.id);
  expect(legacy.userId).toBeNull();
  await expect(attempt(sql`DELETE FROM users WHERE id = ${owner.id}`)).rejects.toThrow(/notes_user_id_users_id_fkey/);
});

test("historical prompts are not implicitly assigned when a fresh identity is created", async () => {
  const [unassigned] = await orm.insert(promptVersions).values({
    version: 1, section: "fixture", promptText: "old fixture prompt",
  }).returning();
  const [fresh] = await orm.insert(users).values({ email: "fresh@example.test" }).returning();
  expect(unassigned.userId).toBeNull();
  const freshRows = await sql`SELECT id FROM prompt_versions WHERE user_id = ${fresh.id}`;
  expect(freshRows).toHaveLength(0);
});
