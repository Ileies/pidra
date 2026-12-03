/**
 * `useTestDatabase()`: one cloned database per test file, from the template the `db tests` runner built.
 * Call it first in the file and `await import` anything that reaches `src/db` afterwards, because
 * that module reads `DATABASE_URL` once at import.
 */
import { afterAll } from "bun:test";
import { SQL } from "bun";
import { assertThrowawayUrl, BRIDGE_OWNER_ID, TEMPLATE, testLayout } from "../../scripts/lib/test-postgres";

export { BRIDGE_OWNER_ID };

export interface TestDatabase {
  name: string;
  url: string;
  sql: SQL;
}

/**
 * `owner: true` (the default) creates the owner account and sets `app.user_id` on the database, so
 * every new connection defaults `user_id` to it like the production role setting does. A test that
 * needs a session with no identity at all (fail-closed checks) passes `owner: false`. In the owner-bridge
 * layout the template already holds the owner and the role defaults, so nothing is created here.
 */
export async function useTestDatabase(options: { owner?: boolean } = {}): Promise<TestDatabase> {
  const adminUrl = process.env.PIDRA_TEST_DATABASE_URL;
  if (!adminUrl) throw new Error("PIDRA_TEST_DATABASE_URL is not set: run these tests with `bun run test:db`, not `bun test`");
  assertThrowawayUrl(adminUrl);

  const name = `t_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  // Small pools: every test file is its own process and `src/db` brings a pool of ten as well.
  const admin = new SQL(adminUrl, { max: 1 });
  await admin.unsafe(`create database ${name} template ${TEMPLATE}`);
  const createOwner = options.owner !== false && testLayout() !== "owner-bridge";
  if (createOwner) await admin.unsafe(`alter database ${name} set app.user_id = '${BRIDGE_OWNER_ID}'`);

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  assertThrowawayUrl(url.href);
  // Overwritten, never read: Bun loads `.env`, whose DATABASE_URL is the production database.
  process.env.DATABASE_URL = url.href;
  const sql = new SQL(url.href, { max: 2 });
  if (createOwner) {
    await sql`insert into users (id, email, email_verified_at, role) values (${BRIDGE_OWNER_ID}, 'owner@bridge.example.test', now(), 'admin')`;
  }

  afterAll(async () => {
    await sql.close();
    await admin.unsafe(`drop database if exists ${name} with (force)`);
    await admin.close();
  });
  return { name, url: url.href, sql };
}

/** Runs `work` on the harness superuser's connection to this clone: in the owner-bridge layout `database.sql` is bound by row-level security and cannot seed another account's rows. */
export async function asSuperuser<T>(database: TestDatabase, work: (su: SQL) => Promise<T>): Promise<T> {
  const raw = process.env.PIDRA_TEST_SUPERUSER_URL;
  if (!raw) throw new Error("PIDRA_TEST_SUPERUSER_URL is not set: run these tests with `bun run test:db`");
  const url = new URL(raw);
  url.pathname = `/${database.name}`;
  assertThrowawayUrl(url.href);
  const su = new SQL(url.href, { max: 1 });
  try {
    return await work(su);
  } finally {
    await su.close();
  }
}

/** Adds a second, active and verified account. */
export async function addAccount(database: TestDatabase, id: string, email: string): Promise<void> {
  await asSuperuser(database, (su) => su`insert into users (id, email, email_verified_at, role) values (${id}, ${email}, now(), 'user')`);
}

/**
 * Points `DATABASE_URL` at a login that may not bypass row-level security, which `userQuery` and
 * `withPipelineUser` demand. Call it before importing the code under test; `database.sql` stays the
 * harness connection for seeding. The default layout's harness login is a superuser, so a throwaway
 * role with full table privileges is created; in the owner-bridge layout the clone's login already is one.
 */
export async function useAppLogin(database: TestDatabase): Promise<void> {
  if (testLayout() === "owner-bridge") return;
  const role = `app_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  await database.sql.unsafe(`create role ${role} login nosuperuser nobypassrls nocreatedb nocreaterole`);
  await database.sql.unsafe(`grant usage on schema public to ${role}`);
  await database.sql.unsafe(`grant all on all tables in schema public to ${role}`);
  await database.sql.unsafe(`grant all on all sequences in schema public to ${role}`);
  const url = new URL(database.url);
  url.username = role;
  assertThrowawayUrl(url.href);
  process.env.DATABASE_URL = url.href;
}
