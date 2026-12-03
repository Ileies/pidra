// Phase 0 experiment only. Both real database drivers log in as a non-owner, non-bypass role;
// these policies and rows exist only in the throwaway test database, not the application schema.
import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { resolve } from "node:path";
import { useTestDatabase } from "./fixtures/database";

// Use the dashboard workspace's pinned driver, not a second copy in the pipeline's dependencies.
const postgres: typeof import("../dashboard/node_modules/postgres") =
  (await import(Bun.resolveSync("postgres", resolve(import.meta.dir, "../dashboard")))).default;
const { sql: admin, url } = await useTestDatabase({ owner: false });
const a = "00000000-0000-4000-8000-000000000001";
const b = "00000000-0000-4000-8000-000000000002";
const appRole = `rls_spike_${crypto.randomUUID().replaceAll("-", "")}`;
const appUrl = new URL(url);
appUrl.username = appRole;

await admin.unsafe(`
  CREATE ROLE ${appRole} LOGIN NOSUPERUSER NOBYPASSRLS;
  CREATE TABLE spike_items (user_id uuid, label text not null);
  INSERT INTO spike_items VALUES ('${a}', 'alpha'), ('${b}', 'beta'), (NULL, 'platform');
  ALTER TABLE spike_items ENABLE ROW LEVEL SECURITY;
  ALTER TABLE spike_items FORCE ROW LEVEL SECURITY;
  CREATE POLICY read_items ON spike_items FOR SELECT TO ${appRole}
    USING ((user_id IS NULL OR user_id = NULLIF(current_setting('app.user_id', true),'')::uuid)
           AND NULLIF(current_setting('app.user_id', true),'') IS NOT NULL);
  CREATE POLICY write_items ON spike_items FOR ALL TO ${appRole}
    USING (user_id = NULLIF(current_setting('app.user_id', true),'')::uuid)
    WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true),'')::uuid);
  GRANT SELECT, INSERT, UPDATE, DELETE ON spike_items TO ${appRole};
`);

// Every one of the 100 synthetic reader rows is private even if it references the same input.
const cohort = Array.from({ length: 100 }, (_, i) => ({
  id: `10000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
  label: `private-verdict-${i + 1}`,
}));
await admin`INSERT INTO spike_items SELECT (item->>'id')::uuid, item->>'label'
           FROM jsonb_array_elements(${JSON.stringify(cohort)}::text::jsonb) item`;

type Tx = {
  labels: () => Promise<string[]>;
  pid: () => Promise<number>;
  add: (owner: string | null, label: string) => Promise<void>;
  remove: (label: string) => Promise<number>;
};
type Client = {
  scoped: <T>(user: string | null, fn: (tx: Tx) => Promise<T>) => Promise<T>;
  close: () => Promise<void>;
};

function bunClient(max: number): Client {
  const pool = new SQL(appUrl.href, { max });
  const orm = drizzle({ client: pool });
  return {
    scoped: (user, fn) => orm.transaction(async (tx) => {
      if (user !== null) await tx.execute(sql`SELECT set_config('app.user_id', ${user}, true)`);
      return fn({
        labels: async () => (await tx.execute<{ label: string }>(sql`SELECT label FROM spike_items ORDER BY label`)).map((r) => r.label),
        pid: async () => (await tx.execute<{ id: number }>(sql`SELECT pg_backend_pid() AS id`))[0].id,
        add: async (owner, label) => { await tx.execute(sql`INSERT INTO spike_items VALUES (${owner}, ${label})`); },
        remove: async (label) => (await tx.execute(sql`DELETE FROM spike_items WHERE label = ${label} RETURNING label`)).length,
      });
    }),
    close: () => pool.close(),
  };
}

function dashboardClient(max: number): Client {
  const pool = postgres(appUrl.href, { max });
  return {
    scoped: (user, fn) => pool.begin(async (tx) => {
      if (user !== null) await tx`SELECT set_config('app.user_id', ${user}, true)`;
      return { value: await fn({
        labels: async () => (await tx`SELECT label FROM spike_items ORDER BY label`).map((r) => r.label),
        pid: async () => (await tx`SELECT pg_backend_pid() AS id`)[0].id,
        add: async (owner, label) => { await tx`INSERT INTO spike_items VALUES (${owner}, ${label})`; },
        remove: async (label) => (await tx`DELETE FROM spike_items WHERE label = ${label} RETURNING label`).length,
      }) };
    }).then((result) => result.value),
    close: () => pool.end(),
  };
}

for (const [name, connect] of [["Drizzle / Bun SQL", bunClient], ["dashboard / postgres.js", dashboardClient]] as const) {
  describe(name, () => {
    const single = connect(1);
    const parallel = connect(2);
    afterAll(async () => { await Promise.all([single.close(), parallel.close()]); });

    test("commit, rollback and changing users never leak a transaction-local identity", async () => {
      const pid = await single.scoped(null, (tx) => tx.pid());
      expect(await single.scoped(a, (tx) => tx.labels())).toEqual(["alpha", "platform"]);
      await expect(single.scoped(a, async (tx) => {
        await tx.add(a, "rolled-back");
        throw new Error("cancel fixture transaction");
      })).rejects.toThrow("cancel fixture transaction");
      expect(await single.scoped(null, (tx) => tx.labels())).toEqual([]);
      expect(await single.scoped(b, (tx) => tx.labels())).toEqual(["beta", "platform"]);
      expect(await single.scoped(a, (tx) => tx.labels())).toEqual(["alpha", "platform"]);
      expect(await single.scoped(null, (tx) => tx.pid())).toBe(pid);
    });

    test("ordinary user writes affect only that user's rows and never platform rows", async () => {
      const assertInsertDenied = async (viewer: string | null, owner: string | null) => {
        let cause: any;
        try { await single.scoped(viewer, (tx) => tx.add(owner, "blocked")); }
        catch (error) { cause = error; }
        const pgError = cause?.cause ?? cause;
        expect(pgError?.errno ?? pgError?.code).toBe("42501");
      };
      await assertInsertDenied(a, b);
      await assertInsertDenied(a, null);
      await assertInsertDenied(null, a);
      await single.scoped(a, async (tx) => {
        expect(await tx.remove("beta")).toBe(0);
        expect(await tx.remove("platform")).toBe(0);
        await tx.add(a, "new");
        expect(await tx.remove("new")).toBe(1);
      });
    });

    test("100 queued reader transactions see only the neutral fixture and their private verdict", async () => {
      // This exercises DB scoping under pool pressure, not worker/provider or end-to-end capacity.
      await Promise.all(cohort.map(async ({ id, label }) => {
        expect(await parallel.scoped(id, (tx) => tx.labels())).toEqual(["platform", label]);
      }));
    });

    test("overlapping transactions on different physical connections keep distinct identities", async () => {
      const both = Promise.withResolvers<void>();
      let ready = 0;
      const read = (user: string) => parallel.scoped(user, async (tx) => {
        const pid = await tx.pid();
        if (++ready === 2) both.resolve();
        await both.promise;
        return { pid, labels: await tx.labels() };
      });
      const [one, two] = await Promise.all([read(a), read(b)]);
      expect(one.pid).not.toBe(two.pid);
      expect(one.labels).toEqual(["alpha", "platform"]);
      expect(two.labels).toEqual(["beta", "platform"]);
    });
  });
}
