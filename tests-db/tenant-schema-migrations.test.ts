// Rehearse the full legacy-to-tenant SQL contract on a fresh synthetic PG17 database per test.
// Query as a non-owner role after enforcement. This is not a test of the deployed app or credentials.
import { expect, test } from "bun:test";
import { SQL } from "bun";
import { createTenantAppRole, type TenantAppGrants } from "./fixtures/tenant-app-role";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";
import { CURRENT_PLATFORM_TABLES, LEGACY_TENANT_TABLES, SCOPED_TENANT_TABLES } from "../src/db/tenant-catalog";

const schema = await readMigrations();
const fixtureRows = await Bun.file(new URL("./fixtures/legacy-ownership-rows.sql", import.meta.url)).text();
const owner = { id: "00000000-0000-4000-8000-000000000001", email: "owner@example.invalid" };
const second = "00000000-0000-4000-8000-000000000002";
const approvedStage = (through: number) => ({ through, owner, enforce: true });

async function usingFixture(fn: (sql: SQL, url: string) => Promise<void>) {
  const local = await createLegacyDatabase(process.env.PIDRA_TEST_DATABASE_URL ?? "");
  try { await fn(local.sql, local.url); } finally { await local.close(); }
}

async function prepare(db: SQL) {
  await runMigrations(db, schema, { through: 1 });
  await db`INSERT INTO users (id,email,email_verified_at,role) VALUES (${owner.id}, ${owner.email}, now(),'admin')`;
}

/** Compare every field, including generated search data and bytea; exclude only the new ownership. */
async function snapshot(db: SQL, t: string): Promise<{ n: number; digest: string }> {
  const [row] = await db.unsafe(`SELECT count(*)::int AS n,
    md5(jsonb_agg(to_jsonb(r) - 'user_id' ORDER BY (to_jsonb(r) - 'user_id'))::text) AS digest
    FROM public."${t}" r`);
  return { n: row.n, digest: row.digest };
}

test("all historical data remain private and byte-equivalent across two independent rehearsals", async () => {
  for (let rehearsal = 0; rehearsal < 2; rehearsal++) await usingFixture(async (db) => {
    await db.unsafe(fixtureRows);
    const tables = [...LEGACY_TENANT_TABLES, "brave_daily_usage"];
    const before = new Map<string, { n: number; digest: string }>();
    for (const t of tables) before.set(t, await snapshot(db, t));
    expect(before.size).toBe(38);
    expect(before.get("daily_reports")?.n).toBe(30);
    await prepare(db);
    await runMigrations(db, schema, approvedStage(4));
    for (const t of tables) {
      expect(await snapshot(db, t)).toEqual(before.get(t)!);
      expect(before.get(t)!.n).toBeGreaterThan(0);
    }
    for (const t of LEGACY_TENANT_TABLES) {
      const [row] = await db.unsafe(`SELECT count(*)::int AS n FROM public."${t}" WHERE user_id = $1`, [owner.id]);
      expect(row.n).toBe(before.get(t)!.n);
    }
    expect(await runMigrations(db, schema, approvedStage(4))).toEqual([]);
  });
});

test("after the final migration every account table forces owner-scoped RLS with a WITH CHECK; only the platform counter is open", async () => {
  await usingFixture(async (db) => {
    await prepare(db);
    await runMigrations(db, schema, { ...approvedStage(schema.length), sessionRoles: await makeFixtureSessionRoles(db) });
    const tables = await db`SELECT c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
      FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' ORDER BY c.relname`;
    const open = tables.filter((t: { rls: boolean; forced: boolean }) => !t.rls || !t.forced).map((t: { name: string }) => t.name);
    expect(open).toEqual([...CURRENT_PLATFORM_TABLES, "schema_migrations"].sort());
    const policies = await db`SELECT tablename, policyname, cmd, qual, with_check, roles::text AS roles
      FROM pg_policies WHERE schemaname = 'public' AND tablename <> 'users' AND policyname NOT IN ('resolver_one_digest','resolver_one_credential','directory_credentials','directory_grants')`;
    const scoped = [...LEGACY_TENANT_TABLES, ...SCOPED_TENANT_TABLES].sort();
    expect(policies.map((p: { tablename: string }) => p.tablename).sort()).toEqual(scoped);
    for (const p of policies) {
      expect([p.policyname, p.cmd, p.roles]).toEqual(["tenant_owner", "ALL", "{public}"]);
      expect(p.with_check).toBe(p.qual);
    }
  });
});

test("0016 leaves every existing mailbox a password mailbox and makes the credential checks bite afterwards", async () => {
  await usingFixture(async (db) => {
    await db.unsafe(fixtureRows);
    const before = await db`SELECT id, password FROM email_accounts ORDER BY id`;
    expect(before.length).toBeGreaterThan(0);
    await prepare(db);
    await runMigrations(db, schema, { ...approvedStage(schema.length), sessionRoles: await makeFixtureSessionRoles(db) });

    const after = await db`SELECT id, password, auth_kind, oauth_refresh_token, oauth_error FROM email_accounts ORDER BY id`;
    expect(after.map((r: any) => [r.id, r.password])).toEqual(before.map((r: any) => [r.id, r.password]));
    for (const r of after) expect([r.auth_kind, r.oauth_refresh_token, r.oauth_error]).toEqual(["password", null, null]);

    const [{ attnotnull }] = await db`SELECT attnotnull FROM pg_attribute WHERE attrelid = 'public.email_accounts'::regclass AND attname = 'password'`;
    expect(attnotnull).toBe(false);
    const constraints = await db`SELECT conname FROM pg_constraint WHERE conrelid = 'public.email_accounts'::regclass AND contype = 'c' ORDER BY conname`;
    expect(constraints.map((c: { conname: string }) => c.conname)).toEqual(["email_accounts_auth_kind_ck", "email_accounts_credential_ck", "email_accounts_kind_ck", "email_accounts_oauth_error_ck"]);
  });
});

test("0017 turns the newsletter flag into a kind under forced RLS, and 0018 drops the flag", async () => {
  await usingFixture(async (db) => {
    await db`INSERT INTO email_accounts (label,host,account_user,password,is_news_account) VALUES
      ('letters','imap.example.invalid','letters@example.invalid','x',true), ('inbox','imap.example.invalid','inbox@example.invalid','x',false)`;
    await prepare(db);
    const sessionRoles = await makeFixtureSessionRoles(db);
    await runMigrations(db, schema, { ...approvedStage(17), sessionRoles });
    const kinds = () => db`SELECT label, kind FROM email_accounts ORDER BY label`.then((rows: any[]) => rows.map((r) => [r.label, r.kind]));
    expect(await kinds()).toEqual([["inbox", "personal"], ["letters", "news"]]);
    // The code deployed before still reads and writes the flag at this point.
    await db`UPDATE email_accounts SET is_news_account = false`;
    await expect(db`UPDATE email_accounts SET kind = 'other'`.execute()).rejects.toThrow("email_accounts_kind_ck");

    await runMigrations(db, schema, { ...approvedStage(18), sessionRoles });
    expect(await kinds()).toEqual([["inbox", "personal"], ["letters", "news"]]);
    expect(await db`SELECT 1 FROM pg_attribute WHERE attrelid = 'public.email_accounts'::regclass AND attname = 'is_news_account'`).toHaveLength(0);
    const [{ relforcerowsecurity }] = await db`SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.email_accounts'::regclass`;
    expect(relforcerowsecurity).toBe(true);
  });
});

test("no auto-owner: missing identity, unverified owner or multiple accounts cannot claim history", async () => {
  await usingFixture(async (db) => {
    await db`INSERT INTO daily_reports (report_date,full_report) VALUES ('2020-01-02','private fixture')`;
    await runMigrations(db, schema);
    const backfill = () => runMigrations(db, schema, approvedStage(2));
    await expect(backfill()).rejects.toThrow("batch rolled back");
    await db`INSERT INTO users (id,email,role) VALUES (${owner.id},${owner.email},'admin')`;
    await expect(backfill()).rejects.toThrow("batch rolled back");
    await db`UPDATE users SET email_verified_at=now()`;
    await expect(runMigrations(db, schema, {through: 2, owner: {...owner, email: "other@example.invalid"}}))
      .rejects.toThrow("batch rolled back");
    await db`INSERT INTO users (id,email) VALUES (${second},'other@example.invalid')`;
    await expect(backfill()).rejects.toThrow("batch rolled back");
    expect((await db`SELECT user_id FROM daily_reports`)[0].user_id).toBeNull();
    expect((await db`SELECT version FROM schema_migrations`).map((r: { version: number }) => r.version)).toEqual([1]);
  });
});

test("unknown global tombstone constraint aborts the gated contract change instead of exposing collision", async () => {
  await usingFixture(async (db) => {
    await prepare(db);
    await runMigrations(db, schema, approvedStage(3));
    await db`CREATE UNIQUE INDEX unknown_legacy_key ON notes (source_key) WHERE source_key IS NOT NULL`;
    await expect(runMigrations(db, schema, approvedStage(4))).rejects.toThrow("batch rolled back");
    expect((await db`SELECT max(version) AS n FROM schema_migrations`)[0].n).toBe(3);
  });
});

test("ambiguous legacy active prompts block rekeying; no version is silently reapproved", async () => {
  await usingFixture(async (db) => {
    await db`INSERT INTO prompt_versions (version,section,prompt_text,active)
      VALUES (1,'review','fictional earlier approval',true), (2,'review','fictional later approval',true)`;
    await prepare(db);
    await runMigrations(db, schema, approvedStage(3));
    await expect(runMigrations(db, schema, approvedStage(4))).rejects.toThrow("batch rolled back");
    expect(await db`SELECT id FROM prompt_versions WHERE active`).toHaveLength(2);
  });
});

test("fixture rejects unscoped system tables, account privilege escalation, or mismatched connection", async () => {
  await usingFixture(async (db, url) => {
    for (const invalid of [{ users: ["UPDATE"] }, { schema_migrations: ["SELECT"] }, { notes: ["TRUNCATE"] }]) {
      await expect(createTenantAppRole({ sql: db, url }, invalid as TenantAppGrants)).rejects.toThrow("Invalid tenant fixture");
    }
    const otherUrl = new URL(url); otherUrl.pathname = "/t_0000000000000000";
    await expect(createTenantAppRole({ sql: db, url: otherUrl.href }, {})).rejects.toThrow("mismatch");
  });
});

test("ordinary app role across all owner tables sees only its scope, cannot update admin or see another reader’s prompts", async () => {
  await usingFixture(async (db, url) => {
    await db.unsafe(fixtureRows);
    await prepare(db);
    await runMigrations(db, schema, approvedStage(4));
    const edges = await db`SELECT conname, array_length(conkey, 1) AS n
      FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace
      AND confrelid <> 'public.users'::regclass`;
    expect(edges).toHaveLength(13);
    expect(edges.every((row: { n: number }) => row.n === 2)).toBe(true);
    const grants: TenantAppGrants = { users: ["SELECT"] };
    for (const t of LEGACY_TENANT_TABLES) grants[t] = ["SELECT", "INSERT", "UPDATE", "DELETE"];
    const app = await createTenantAppRole({sql: db, url}, grants);
    await db`INSERT INTO users(id,email) VALUES (${second},'other@example.invalid')`;
    const pool = new SQL(app.url, { max: 1 });
    try {
      expect((await pool`SELECT has_table_privilege('public.users','UPDATE') AS ok`)[0].ok).toBe(false);
      expect((await pool`SELECT has_table_privilege('public.brave_daily_usage','SELECT') AS ok`)[0].ok).toBe(false);
      expect((await pool`SELECT has_table_privilege('public.notes','TRUNCATE') AS ok`)[0].ok).toBe(false);
      // Even an accidental UPDATE grant still does not override the own-account read-only policy.
      await db.unsafe(`GRANT UPDATE ON public.users TO ${app.role}`);
      const scope = <T>(id: string | null, fn: (tx: SQL) => Promise<T>) =>
        pool.begin(async (tx) => {
          if (id !== null) await tx`SELECT set_config('app.user_id', ${id}, true)`;
          return fn(tx);
        });
      for (const id of [null, second, owner.id]) {
        await scope(id, async (tx) => {
          for (const t of LEGACY_TENANT_TABLES) {
            const [row] = await tx.unsafe(`SELECT count(*)::int AS n FROM public."${t}"`);
            expect(row.n).toBe(id === owner.id ? (t === "daily_reports" ? 30 : 1) : 0);
          }
          expect((await tx`SELECT id FROM users`).map((u: { id: string }) => u.id)).toEqual(id ? [id] : []);
          expect(await tx`SELECT id FROM prompt_versions`).toHaveLength(id === owner.id ? 1 : 0);
        });
      }
      const cross = (fn: (tx: SQL) => Promise<unknown>) => scope(second, fn);
      expect(await cross(async (tx) => await tx`UPDATE users SET role='admin' RETURNING id`)).toHaveLength(0);
      await expect(cross(async (tx) => await tx`INSERT INTO notes(user_id,scope,content)
        VALUES (${owner.id}, 'personal','foreign assignment')`)).rejects.toThrow(/row-level security/i);
      const [existing] = await db`SELECT id FROM notes WHERE user_id=${owner.id}`;
      await expect(cross(async (tx) => await tx`INSERT INTO note_revisions(user_id,note_id,operation,changed_by)
        VALUES (${second},${existing.id},'edit','user')`)).rejects.toThrow(/foreign key/i);
      await scope(second, async (tx) => {
        await tx`INSERT INTO daily_reports(user_id,report_date) VALUES (${second},'2020-01-02')`;
        await tx`INSERT INTO raw_items(user_id,run_date,source_type,message_id) VALUES (${second},'2020-01-02','web_news','fixture-news')`;
        await tx`INSERT INTO notes(user_id,scope,source_key,content) VALUES (${second},'personal','fixture-tombstone','new rule')`;
        await tx`INSERT INTO contacts(user_id,identifier) VALUES (${second},'shared@example.invalid')`;
        await tx`INSERT INTO user_settings(user_id) VALUES (${second})`;
        await tx`INSERT INTO prompt_versions(user_id,version,section,prompt_text,active)
          VALUES (${second},1,'fixture','synthetic second-reader override',true)`;
        expect((await tx`SELECT prompt_text FROM prompt_versions`)[0].prompt_text).toBe("synthetic second-reader override");
        expect((await tx`SELECT count(*)::int AS n FROM daily_reports`)[0].n).toBe(1);
        expect((await tx`SELECT count(*)::int AS n FROM notes`)[0].n).toBe(1);
      });
      await scope(owner.id, async (tx) => {
        await tx`DELETE FROM skill_executions`;
        const [rev] = await tx`SELECT user_id,skill_execution_id FROM note_revisions`;
        expect(rev.user_id).toBe(owner.id);
        expect(rev.skill_execution_id).toBeNull();
        await tx`DELETE FROM chat_conversations`;
        expect(await tx`SELECT id FROM chat_messages`).toHaveLength(0);
      });
    } finally { await pool.close(); }
  });
});
