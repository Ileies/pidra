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
