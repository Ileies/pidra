// Use real throwaway Postgres: prove all-or-nothing SQL and journal writes, exact checksums,
// serialization, a frozen legacy schema despite current ORM changes, and fail-closed stage limits.
import { expect, test } from "bun:test";
import { SQL } from "bun";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { useTestDatabase } from "./fixtures/database";

const owner = { id: randomUUID(), email: "fixture@example.invalid" };
function file(version: number, sql: string, label = "fixture") {
  return { version, sql, name: String(version).padStart(4, "0") + "_" + label + ".sql",
    sha256: createHash("sha256").update(sql).digest("hex") };
}
const mkTable = file(1, "CREATE TABLE migration_marker (n integer NOT NULL); INSERT INTO migration_marker VALUES (1);");
const addMarker = file(2, "INSERT INTO migration_marker VALUES (2);");

test("loader permits only contiguous, regular, byte-checked SQL files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pidra-migration-files-"));
  try {
    await expect(readMigrations(dir)).rejects.toThrow("No numbered");
    await writeFile(join(dir, mkTable.name), mkTable.sql);
    expect(await readMigrations(dir)).toEqual([mkTable]);
    await writeFile(join(dir, "0003_gap.sql"), "SELECT 1;");
    await expect(readMigrations(dir)).rejects.toThrow("sequence");
    await rm(join(dir, "0003_gap.sql"));
    await symlink(join(dir, mkTable.name), join(dir, "0002_link.sql"));
    await expect(readMigrations(dir)).rejects.toThrow("regular");
    await rm(join(dir, "0002_link.sql"));
    await writeFile(join(dir, "0001_duplicate.sql"), "SELECT 1;");
    await expect(readMigrations(dir)).rejects.toThrow("sequence");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

const once = await useTestDatabase();
test("only additive stage by default, repeated unchanged files are skipped, inputs are transaction-local", async () => {
  const stage2 = file(2, "CREATE TABLE chosen AS SELECT current_setting('pidra.migration_owner_id')::uuid AS id;");
  const stage3 = file(3, "ALTER TABLE migration_marker ADD COLUMN enforced bool DEFAULT true;");
  const files = [mkTable, stage2, stage3];
  expect(await runMigrations(once.sql, files)).toEqual([mkTable.name]);
  expect(await runMigrations(once.sql, files)).toEqual([]);
  await expect(runMigrations(once.sql, files, { through: 2 })).rejects.toThrow("explicit verified owner");
  await expect(runMigrations(once.sql, files, { through: 3, owner })).rejects.toThrow("explicitly enabled");
  expect(await runMigrations(once.sql, files, { through: 3, owner, enforce: true })).toEqual([stage2.name,stage3.name]);
  expect((await once.sql`SELECT id FROM chosen`)[0].id).toBe(owner.id);
  expect((await once.sql`SELECT nullif(current_setting('pidra.migration_owner_id', true),'') AS v`)[0].v).toBeNull();
  const ledger = await once.sql`SELECT version, name, sha256 FROM schema_migrations ORDER BY version`;
  expect(ledger.map((r: { sha256: string }) => r.sha256)).toEqual(files.map((f) => f.sha256));
  await expect(runMigrations(once.sql, files, { through: 1 })).rejects.toThrow("precedes already applied");
});

const rollback = await useTestDatabase();
test("failure rolls back every pending migration plus journal initialization; transaction controls cannot commit early", async () => {
  const opts = { through: 2, owner };
  const sensitiveMarker = "synthetic_row_detail";
  const bad = file(2, `INSERT INTO migration_marker VALUES (2); DO $$ BEGIN RAISE EXCEPTION '${sensitiveMarker}'; END $$;`);
  for (const failed of [bad, file(2, "INSERT INTO migration_marker VALUES (2); COMMIT;")]) {
    const error = await runMigrations(rollback.sql, [mkTable, failed], opts).catch((e: Error) => e.message);
    expect(error).toContain("rolled back");
    expect(error).not.toContain(sensitiveMarker);
    expect((await rollback.sql`SELECT to_regclass('migration_marker') IS NULL AND to_regclass('schema_migrations') IS NULL AS ok`)[0].ok).toBe(true);
  }
  expect(await runMigrations(rollback.sql, [mkTable, addMarker], opts)).toHaveLength(2);
  expect((await rollback.sql`SELECT n FROM migration_marker ORDER BY n`).map((r: { n: number }) => r.n)).toEqual([1, 2]);
});

const drift = await useTestDatabase();
test("detects edited SQL, renames, missing versions and journal drift before applying anything", async () => {
  await runMigrations(drift.sql, [mkTable]);
  for (const changed of [file(1, mkTable.sql + "\n"), file(1, mkTable.sql, "renamed")]) {
    await expect(runMigrations(drift.sql, [changed, addMarker], { through: 2, owner })).rejects.toThrow("history differs");
  }
  await expect(runMigrations(drift.sql, [{ ...mkTable, sql: "SELECT 2" }])).rejects.toThrow("manifest");
  await expect(runMigrations(drift.sql, [mkTable, file(3, "SELECT 3")], { through: 2, owner })).rejects.toThrow("manifest");
  await drift.sql`UPDATE schema_migrations SET version = 2 WHERE version = 1`;
  await expect(runMigrations(drift.sql, [mkTable, addMarker], { through: 2, owner })).rejects.toThrow("history differs");
  expect((await drift.sql`SELECT n FROM migration_marker`).length).toBe(1);
});

const concurrently = await useTestDatabase();
test("separate sessions racing on a fresh journal apply DDL exactly once", async () => {
  const other = new SQL(concurrently.url, { max: 1 });
  try {
    const f = file(1, "SELECT pg_sleep(0.1); CREATE TABLE migration_once (n integer); INSERT INTO migration_once VALUES (1);");
    const results = await Promise.all([runMigrations(concurrently.sql, [f]), runMigrations(other, [f])]);
    expect(results.map((r) => r.length).sort()).toEqual([0, 1]);
    expect((await concurrently.sql`SELECT count(*)::int AS n FROM migration_once`)[0].n).toBe(1);
  } finally { await other.close(); }
});

test("rejects maintenance DB, rejects external fixture URL before connecting; legacy snapshot has no data or tenant schema", async () => {
  await expect(createLegacyDatabase("postgres://test@not-a-real-server.invalid:5432/postgres")).rejects.toThrow("local throwaway");
  const admin = new SQL(process.env.PIDRA_TEST_DATABASE_URL!, { max: 1 });
  try { await expect(runMigrations(admin, [mkTable])).rejects.toThrow("outside an isolated local test database"); }
  finally { await admin.close(); }
  const fixture = await createLegacyDatabase(process.env.PIDRA_TEST_DATABASE_URL!);
  try {
    const [r] = await fixture.sql`SELECT (SELECT count(*)::int FROM information_schema.tables WHERE table_schema='public') AS tables,
      to_regclass('public.users') IS NULL AS legacy,
      (SELECT count(*)::int FROM daily_reports) AS reports,
      (SELECT count(*)::int FROM information_schema.columns WHERE column_name='search_tsv' AND table_schema='public') AS search_columns`;
    expect([r.tables, r.legacy, r.reports, r.search_columns]).toEqual([39, true, 0, 3]);
  } finally { await fixture.close(); }
});

test("CLI refuses caller-supplied target URLs and enforcement without stage consent", async () => {
  for (const args of [["postgres://test@not-a-real-server.invalid:5432/prod"], ["--through=3"], ["--enforce"]]) {
    const proc = Bun.spawn([process.execPath, "--no-env-file", "scripts/migrations/rehearse.ts", ...args],
      { stdout: "pipe", stderr: "pipe" });
    const [exit, error] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(exit).toBe(1);
    expect(error).not.toContain("not-a-real-server");
  }
});
