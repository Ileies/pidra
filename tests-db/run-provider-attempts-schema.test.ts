// Read/write schema contract on a local throwaway Postgres; no provider use.
import { afterAll, expect, test } from "bun:test";
import { SQL } from "bun";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";
import { createTenantAppRole } from "./fixtures/tenant-app-role";

const fixture = await createLegacyDatabase(process.env.PIDRA_TEST_DATABASE_URL ?? "");
const db = fixture.sql;
const primary = crypto.randomUUID();
const other = crypto.randomUUID();
const owner = { id: primary, email: "provider-attempt-owner@example.invalid" };
const migrations = await readMigrations();
const sessionRoles = await makeFixtureSessionRoles(db);
await runMigrations(db, migrations);
await db`INSERT INTO users (id,email,email_verified_at,role) VALUES (${primary},${owner.email},now(),'admin')`;
await db`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO PUBLIC`;
const target = { through: 8, owner, enforce: true, sessionRoles };
await runMigrations(db, migrations, target);
await db`INSERT INTO users (id,email) VALUES (${other},'provider-attempt-second@example.invalid')`;

const runDate = "2034-04-01";
const [a, b] = await db`INSERT INTO pipeline_runs(user_id,run_date) VALUES (${primary},${runDate}),(${other},${runDate})
RETURNING id,user_id`;
const runtime = await createTenantAppRole(fixture, { run_provider_attempts: ["SELECT", "INSERT", "UPDATE"] });
const app = new SQL(runtime.url, { max: 1 });
afterAll(async () => { try { await app.close(); } finally { await fixture.close(); } });

function scoped<T>(user: string | null, fn: (tx: SQL) => Promise<T>) {
  return app.begin(async (tx) => {
    if (user !== null) await tx`SELECT set_config('app.user_id', ${user}, true)`;
    return fn(tx);
  });
}

test("only granted scope can add ledger records for owned runs; no access to platform quota", async () => {
  expect(await runMigrations(db, migrations, target)).toEqual([]);
  const [permissions] = await db`SELECT relrowsecurity, relforcerowsecurity, NOT EXISTS (
    SELECT FROM aclexplode(relacl) a WHERE a.grantee = 0
  ) AS no_public_grants FROM pg_class WHERE oid = 'public.run_provider_attempts'::regclass`;
  expect(permissions).toEqual({ relrowsecurity: true, relforcerowsecurity: true, no_public_grants: true });
  expect((await app`SELECT has_table_privilege('public.brave_daily_usage','SELECT,INSERT,UPDATE,DELETE') AS permitted`)[0].permitted).toBe(false);

  await scoped(primary, async (tx) => {
    await tx`INSERT INTO run_provider_attempts (user_id,run_id,provider,operation,model,requested_tier,status)
    VALUES (${primary},${a.id},'openai','extraction','synthetic-model-1','flex','started')`;
    expect(await tx`SELECT status FROM run_provider_attempts WHERE run_id=${a.id}`).toEqual([{ status: "started" }]);
  });
  for (const user of [other, null]) await scoped(user, async (tx) => {
    expect(await tx`SELECT status FROM run_provider_attempts WHERE run_id=${a.id}`).toHaveLength(0);
    expect(await tx`UPDATE run_provider_attempts SET model='different' WHERE run_id=${a.id} RETURNING id`).toHaveLength(0);
  });
  await expect(scoped(other, async (tx) => {
    await tx`INSERT INTO run_provider_attempts (user_id,run_id,provider,operation,status)
    VALUES (${primary},${a.id},'openai','extraction','started')`;
  })).rejects.toThrow(/row-level security/i);
  await expect(scoped(other, async (tx) => {
    await tx`INSERT INTO run_provider_attempts (user_id,run_id,provider,operation,status)
    VALUES (${other},${a.id},'openai','extraction','started')`;
  })).rejects.toThrow("run_provider_attempts_run_owner_fk");
});

test("a supplied Brave quota day is required and kept separately from the report and attempt timestamps", async () => {
  const attempt = (provider: string, operation: string, day: string | null, model: string | null = null) =>
    scoped(other, async (tx) => {
      const [row] = await tx`INSERT INTO run_provider_attempts
      (user_id,run_id,provider,operation,quota_day,model,status,started_at)
      VALUES (${other},${b.id},${provider},${operation},${day},${model},'started','2034-04-01T00:00:01Z')
      RETURNING id,quota_day::text AS day`;
      return row;
    });
  for (const [provider, operation, day, model] of [
    ["brave", "context", null], ["brave", "conversation", "2034-03-31"], ["openai", "web", null],
    ["openai", "synthesis", "2034-03-31"], ["brave", "news", "2034-03-31", "m1"],
  ] as const) {
    await expect(attempt(provider, operation, day, model)).rejects.toThrow("run_provider_attempts_provider_operation_ck");
  }
  const { day, id } = await attempt("brave", "context", "2034-03-31");
  expect(day).toBe("2034-03-31");
  const updated = await scoped(other, async (tx) => {
    const [row] = await tx`UPDATE run_provider_attempts SET status='failed',finished_at='2034-04-01T00:00:02Z'
    WHERE user_id=${other} AND id=${id} RETURNING status,http_status,tokens_in,tokens_out`;
    return row;
  });
  expect(updated).toEqual({ status: "failed", http_status: null, tokens_in: null, tokens_out: null });
});

test("reported outcomes may be unknown, never negative or attached to an unfinished attempt", async () => {
  const insert = (
    status: "started" | "succeeded" | "failed", input: number | null, cached: number | null, http: number | null,
    done = status !== "started",
  ) => scoped(primary, async (tx) => {
    const [row] = await tx`INSERT INTO run_provider_attempts
       (user_id,run_id,provider,operation,status,finished_at,tokens_in,cached_input_tokens,http_status)
       VALUES(${primary},${a.id},'openai','synthesis',${status},CASE WHEN ${done} THEN now() END,${input},${cached},${http})
       RETURNING status,tokens_in,cached_input_tokens,http_status`;
    return row;
  });
  await expect(insert("started", 1, null, null)).rejects.toThrow("run_provider_attempts_outcomes_ck");
  await expect(insert("succeeded", 1, 2, 200)).rejects.toThrow("run_provider_attempts_outcomes_ck");
  await expect(insert("succeeded", -1, null, 200)).rejects.toThrow("run_provider_attempts_outcomes_ck");
  await expect(insert("failed", null, null, 999)).rejects.toThrow("run_provider_attempts_outcomes_ck");
  await expect(insert("failed", null, null, null, false)).rejects.toThrow("run_provider_attempts_time_ck");
  expect(await insert("succeeded", 12, 0, 200)).toEqual({
    status: "succeeded", tokens_in: 12, cached_input_tokens: 0, http_status: 200,
  });
  expect(await insert("failed", null, null, null)).toEqual({
    status: "failed", tokens_in: null, cached_input_tokens: null, http_status: null,
  });
});
