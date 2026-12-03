// Covers a synthetic legacy install that never got the old, manually applied search DDL.
import { expect, test } from "bun:test";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";

test("numbered migration restores archive search without rewriting synthetic historical content", async () => {
  const admin = process.env.PIDRA_TEST_DATABASE_URL;
  if (!admin) throw new Error("Run through bun run test:db");
  const db = await createLegacyDatabase(admin);
  try {
    await db.sql.unsafe(`
      ALTER TABLE public.daily_reports DROP COLUMN search_tsv;
      ALTER TABLE public.extractions DROP COLUMN search_tsv;
      ALTER TABLE public.notes DROP COLUMN search_tsv;
      INSERT INTO public.daily_reports (report_date,full_report) VALUES ('2031-02-03','synthetic archives');
      INSERT INTO public.extractions (run_date,extracted_json)
        VALUES ('2031-02-03','{"headline":"synthetic","key_claim":"fixture archive"}');
      INSERT INTO public.notes (scope,content,deleted_at) VALUES ('personal','fixture tombstone', now());
    `);
    const files = await readMigrations();
    await runMigrations(db.sql, files, { through: 1 });
    const owner = { id: crypto.randomUUID(), email: "archive-owner@example.test" };
    await db.sql`INSERT INTO public.users (id,email,email_verified_at,role)
                 VALUES (${owner.id}, ${owner.email}, now(), 'admin')`;
    const sessionRoles = await makeFixtureSessionRoles(db.sql);
    const options = { through: 6, owner, enforce: true, sessionRoles };
    const applied = await runMigrations(db.sql, files, options);
    expect(applied.at(-1)).toBe("0006_tenant_search.sql");
    expect(await runMigrations(db.sql, files, options)).toEqual([]);
    const [row] = await db.sql`SELECT
      (SELECT full_report = 'synthetic archives' AND user_id = ${owner.id}
           AND search_tsv @@ to_tsquery('simple','arch:*') FROM public.daily_reports) AS reports,
      (SELECT extracted_json ->> 'headline' = 'synthetic' AND user_id = ${owner.id}
           AND search_tsv @@ to_tsquery('simple','arch:*') FROM public.extractions) AS extraction,
      (SELECT content = 'fixture tombstone' AND user_id = ${owner.id} AND deleted_at IS NOT NULL
           AND search_tsv @@ to_tsquery('simple','tomb:*') FROM public.notes) AS notes`;
    expect(row).toEqual({ reports: true, extraction: true, notes: true });
    const indexes = await db.sql`
      SELECT indexname, indexdef
      FROM pg_catalog.pg_indexes
      WHERE schemaname = 'public' AND indexname LIKE '%_tenant_search_idx' ORDER BY indexname
    `;
    expect(indexes).toEqual([
      { indexname: "daily_reports_tenant_search_idx", indexdef: expect.stringContaining("USING gin (user_id, search_tsv)") },
      { indexname: "extractions_tenant_search_idx", indexdef: expect.stringContaining("USING gin (user_id, search_tsv)") },
      { indexname: "notes_tenant_search_idx", indexdef: expect.stringContaining("USING gin (user_id, search_tsv) WHERE (deleted_at IS NULL)") },
    ]);
  } finally { await db.close(); }
});
