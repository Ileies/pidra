// New audio tables are migration-only private history, not part of the historical backfill.
import { afterAll, expect, test } from "bun:test";
import { SQL } from "bun";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";
import { createTenantAppRole } from "./fixtures/tenant-app-role";

const fixture = await createLegacyDatabase(process.env.PIDRA_TEST_DATABASE_URL ?? "");
const db = fixture.sql;
afterAll(fixture.close);
const a = crypto.randomUUID();
const b = crypto.randomUUID();
const owner = { id: a, email: "audio-job-fixture@example.invalid" };
const migrations = await readMigrations();
await runMigrations(db, migrations);
await db`INSERT INTO users (id,email,email_verified_at,role) VALUES (${a},${owner.email},now(),'admin')`;
const sessionRoles = await makeFixtureSessionRoles(db);
// Simulate an accidental inherited default: stage 7 must leave no PUBLIC privilege.
await db`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT ON TABLES TO PUBLIC`;
const complete = { through: 7, owner, enforce: true, sessionRoles };
await runMigrations(db, migrations, complete);
await db`INSERT INTO users (id,email) VALUES (${b},'audio-job-second@example.invalid')`;
const role = await createTenantAppRole(fixture, {
  audio_generation_jobs: ["SELECT", "INSERT", "UPDATE"],
  audio_provider_attempts: ["SELECT", "INSERT", "UPDATE"],
});
const app = new SQL(role.url, { max: 1 });
afterAll(() => app.close());

function scoped<T>(user: string | null, fn: (tx: SQL) => Promise<T>) {
  return app.begin(async (tx) => {
    if (user !== null) await tx`SELECT set_config('app.user_id', ${user}, true)`;
    return fn(tx);
  });
}

const day = "2030-01-02";
const variant = "synthetic.reader:sample";

async function claim(tx: SQL, user: string, key: string) {
  const [row] = await tx`INSERT INTO audio_generation_jobs (user_id,report_date,chapter_key,variant,status)
  VALUES (${user},${day},${key},${variant},'running') RETURNING id`;
  return row.id as string;
}

test("stage 7 replays via its ledger and requires own scope and explicit grants", async () => {
  expect(await runMigrations(db, migrations, complete)).toEqual([]);
  const metadata = await db`SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, NOT EXISTS (
    SELECT FROM aclexplode(c.relacl) a WHERE a.grantee = 0
  ) AS no_public_grants FROM pg_class c WHERE c.oid IN ('public.audio_generation_jobs'::regclass,'public.audio_provider_attempts'::regclass)`;
  expect(metadata).toHaveLength(2);
  expect(metadata.every((r) => r.relrowsecurity && r.relforcerowsecurity && r.no_public_grants)).toBe(true);
  const id = await scoped(a, (tx) => claim(tx, a, "aa01"));
  await scoped(a, async (tx) => {
    await tx`INSERT INTO audio_provider_attempts (user_id,job_id,chars,status) VALUES (${a},${id},38,'started')`;
  });
  for (const user of [b, null]) await scoped(user, async (tx) => {
    expect(await tx`SELECT id FROM audio_generation_jobs WHERE id=${id}`).toHaveLength(0);
    expect(await tx`SELECT id FROM audio_provider_attempts WHERE job_id=${id}`).toHaveLength(0);
    expect(await tx`UPDATE audio_generation_jobs SET started_at=now() WHERE id=${id} RETURNING id`).toHaveLength(0);
  });
  await expect(scoped(b, (tx) => claim(tx, a, "aa02"))).rejects.toThrow(/row-level security/i);
  await expect(scoped(b, async (tx) => {
    await tx`INSERT INTO audio_provider_attempts(user_id,job_id,chars,status) VALUES (${b},${id},1,'started')`;
  })).rejects.toThrow(/foreign key/i);
});

test("active and failed claims block repeats, same keys work across accounts, confirmed stale releases only its owner", async () => {
  const key = "aa03";
  const [first, second] = await Promise.all([scoped(a, (tx) => claim(tx, a, key)), scoped(b, (tx) => claim(tx, b, key))]);
  expect(first).not.toEqual(second);
  await expect(scoped(a, (tx) => claim(tx, a, key))).rejects.toThrow("audio_generation_jobs_claim_uq");
  await scoped(a, async (tx) => {
    await tx`UPDATE audio_generation_jobs SET status='failed',finished_at=now() WHERE user_id=${a} AND id=${first}`;
  });
  await expect(scoped(a, (tx) => claim(tx, a, key))).rejects.toThrow("audio_generation_jobs_claim_uq");
  await scoped(a, async (tx) => {
    await tx`UPDATE audio_generation_jobs SET status='stale',finished_at=now() WHERE user_id=${a} AND id=${first}`;
  });
  expect(await scoped(a, (tx) => claim(tx, a, key))).not.toEqual(first);
  await expect(scoped(b, (tx) => claim(tx, b, key))).rejects.toThrow("audio_generation_jobs_claim_uq");
});

test("duration and estimate checks preserve unknown provider outcomes and history outlives a pruned cache", async () => {
  const key = "aa04";
  const job = await scoped(a, (tx) => claim(tx, a, key));
  await expect(scoped(a, async (tx) => {
    await tx`UPDATE audio_generation_jobs SET status='published',finished_at=now() WHERE user_id=${a} AND id=${job}`;
  })).rejects.toThrow("audio_generation_jobs_duration_ck");
  await expect(scoped(a, async (tx) => {
    await tx`INSERT INTO audio_provider_attempts(user_id,job_id,chars,status,estimated_cost_usd)
    VALUES (${a},${job},31,'started',0)`;
  })).rejects.toThrow("audio_provider_attempts_outcome_ck");
  await expect(scoped(a, async (tx) => {
    await tx`INSERT INTO audio_provider_attempts(user_id,job_id,chars,status,finished_at,duration_ms,estimated_cost_usd)
    VALUES (${a},${job},31,'succeeded',now(),2000,'NaN')`;
  })).rejects.toThrow("audio_provider_attempts_outcome_ck");
  await scoped(a, async (tx) => {
    await tx`INSERT INTO audio_provider_attempts(user_id,job_id,chars,status,finished_at)
    VALUES (${a},${job},31,'failed',now())`;
    await tx`INSERT INTO audio_provider_attempts(user_id,job_id,chars,status,finished_at,duration_ms,estimated_cost_usd)
    VALUES (${a},${job},31,'succeeded',now(),2000,0.001234567891)`;
    await tx`UPDATE audio_generation_jobs SET status='published',finished_at=now(),published_duration_ms=2000
    WHERE user_id=${a} AND id=${job}`;
  });
  await db`INSERT INTO report_audio(user_id,report_date,chapter_key,variant,audio,duration_ms,chars)
    VALUES (${a},${day},${key},${variant},''::bytea,2000,31)`;
  await db`DELETE FROM report_audio WHERE user_id=${a} AND report_date=${day} AND chapter_key=${key}`;
  const records = await scoped(a, async (tx) => {
    const rows = await tx`SELECT status,duration_ms,estimated_cost_usd::text AS cost FROM audio_provider_attempts
    WHERE user_id=${a} AND job_id=${job} ORDER BY status`;
    return { rows };
  });
  expect(records.rows).toEqual([
    { status: "failed", duration_ms: null, cost: null },
    { status: "succeeded", duration_ms: 2000, cost: "0.001234567891" },
  ]);
});
