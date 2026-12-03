// A non-superuser login for tests that drive dashboard code: `userQuery` refuses a superuser, as it
// must, so the default layout needs a real application role. The owner-bridge layout already
// connects as one. Call after `useTestDatabase()` and before the first dashboard import.
import { SQL } from "bun";
import { assertThrowawayUrl, testLayout } from "../../scripts/lib/test-postgres";
import type { TestDatabase } from "./database";
import { setPrivateEnv } from "./dashboard";

/** Points `DATABASE_URL` (and the dashboard's private env) at an app-role login on `database`; returns that URL. */
export async function useAppLogin(database: TestDatabase): Promise<string> {
  if (testLayout() === "owner-bridge") {
    setPrivateEnv();
    return database.url;
  }
  const role = `app_${crypto.randomUUID().replaceAll("-", "")}`;
  await database.sql.unsafe(`
    CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS;
    GRANT USAGE ON SCHEMA public TO ${role};
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role};
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ${role};
  `);
  const url = new URL(database.url);
  url.username = role;
  assertThrowawayUrl(url.href);
  process.env.DATABASE_URL = url.href;
  setPrivateEnv();
  return url.href;
}

/**
 * The harness superuser on `database`, for seeding rows of several accounts with explicit `user_id`
 * (RLS does not apply to it). Each statement uses its own short-lived connection, so no superuser
 * session is left open when the fixture drops the database.
 */
export function harnessSql(database: TestDatabase) {
  const base = process.env.PIDRA_TEST_SUPERUSER_URL;
  if (!base) throw new Error("PIDRA_TEST_SUPERUSER_URL is not set: run these tests with `bun run test:db`");
  const url = new URL(base);
  url.pathname = `/${database.name}`;
  assertThrowawayUrl(url.href);
  const run = async <T>(fn: (sql: SQL) => Promise<T>): Promise<T> => {
    const sql = new SQL(url.href, { max: 1 });
    try { return await fn(sql); } finally { await sql.close(); }
  };
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => run((sql) => sql(strings, ...values) as Promise<any[]>);
  tag.unsafe = (text: string) => run((sql) => sql.unsafe(text) as Promise<any[]>);
  return tag;
}
