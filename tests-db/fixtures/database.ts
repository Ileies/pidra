/**
 * `useTestDatabase()`: one cloned database per test file, from the template the `db tests` runner built.
 * Call it first in the file and `await import` anything that reaches `src/db` afterwards, because
 * that module reads `DATABASE_URL` once at import.
 */
import { afterAll } from "bun:test";
import { SQL } from "bun";
import { assertThrowawayUrl, BRIDGE_OWNER_ID, TEMPLATE, TEST_SESSION_ROLES, testLayout } from "../../scripts/lib/test-postgres";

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
  const sql = new SQL(url.href, { max: 2 });
  // The scoped pipeline helper refuses a superuser, so the default layout's application connection is
  // a plain login that owns nothing; `sql` stays the harness superuser for setup and assertions.
  // The owner-bridge layout's admin login is already a non-superuser table owner.
  let appUrl = url.href;
  let appRole: string | null = null;
  if (testLayout() !== "owner-bridge") {
    appRole = `app_${name}`;
    await sql.unsafe(`create role ${appRole} login nosuperuser nobypassrls`);
    await sql.unsafe(`grant all on all tables in schema public to ${appRole}`);
    await sql.unsafe(`grant all on all sequences in schema public to ${appRole}`);
    // Like production's app role: the execute-only session and passkey lookups, no table access through them.
    await sql.unsafe(`grant ${TEST_SESSION_ROLES.execute} to ${appRole} with inherit true, set false`);
    const appLogin = new URL(url.href);
    appLogin.username = appRole;
    appUrl = appLogin.href;
    assertThrowawayUrl(appUrl);
  }
  // Overwritten, never read: Bun loads `.env`, whose DATABASE_URL is the production database.
  process.env.DATABASE_URL = appUrl;
  if (createOwner) {
    await sql`insert into users (id, email, email_verified_at, role) values (${BRIDGE_OWNER_ID}, 'owner@bridge.example.test', now(), 'admin')`;
  }

  afterAll(async () => {
    await sql.close();
    await admin.unsafe(`drop database if exists ${name} with (force)`);
    if (appRole) await admin.unsafe(`drop role if exists ${appRole}`);
    await admin.close();
  });
  return { name, url: url.href, sql };
}

function openSuperuser(database: TestDatabase): SQL {
  const raw = process.env.PIDRA_TEST_SUPERUSER_URL;
  if (!raw) throw new Error("PIDRA_TEST_SUPERUSER_URL is not set: run these tests with `bun run test:db`");
  const url = new URL(raw);
  url.pathname = `/${database.name}`;
  assertThrowawayUrl(url.href);
  return new SQL(url.href, { max: 1 });
}

/** Runs `work` on the harness superuser's connection and closes it, however `work` ends. */
export async function asSuperuser<T>(database: TestDatabase, work: (su: SQL) => Promise<T>): Promise<T> {
  const su = openSuperuser(database);
  try {
    return await work(su);
  } finally {
    await su.close();
  }
}

/** The harness superuser as a tagged template (and `.unsafe`): one statement on its own short-lived connection. */
export type SuperuserSql = {
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<any[]>;
  unsafe(text: string): Promise<any[]>;
};

/**
 * The harness superuser on this clone, for seeding rows of any account and reading across accounts (RLS does
 * not apply, so rows must name `user_id`; the owner-bridge login is pinned to one account and cannot insert
 * into `users`). Every statement uses its own connection, so none is left open when the clone is dropped.
 * Several statements that must share a session go through `asSuperuser`.
 */
export function superuserSql(database: TestDatabase): SuperuserSql {
  const tag = ((strings: TemplateStringsArray, ...values: unknown[]) =>
    asSuperuser(database, async (su) => [...(await su(strings, ...values))])) as SuperuserSql;
  tag.unsafe = (text) => asSuperuser(database, async (su) => [...(await su.unsafe(text))]);
  return tag;
}

/** Adds a second, active and verified account, as the superuser. */
export async function addAccount(database: TestDatabase, id: string, email: string): Promise<void> {
  await asSuperuser(database, (su) => su`insert into users (id, email, email_verified_at, role) values (${id}, ${email}, now(), 'admin')`);
}
