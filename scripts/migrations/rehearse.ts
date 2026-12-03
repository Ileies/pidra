// The only migration CLI at this stage: creates and destroys its own test cluster and refuses
// connection options. Run from repo root: bun --no-env-file scripts/migrations/rehearse.ts [--through=<N>] [--enforce]
import { randomUUID } from "node:crypto";
import { startTestPostgres } from "../lib/test-postgres";
import { createLegacyDatabase } from "./legacy-fixture";
import { readMigrations, runMigrations } from "./runner";
import { makeFixtureSessionRoles } from "./session-roles";

async function main(args: string[]) {
  const targets = args.filter((arg) => /^--through=[1-9]\d?$/.test(arg));
  const flags = args.filter((arg) => arg === "--enforce");
  if (targets.length > 1 || flags.length > 1 || targets.length + flags.length !== args.length) {
    throw new Error("Only --through=<migration number> and --enforce are accepted; no connection URL or production mode");
  }
  const through = targets.length ? Number(targets[0].slice("--through=".length)) : 1;
  const enforce = flags.length === 1;
  if (enforce !== (through >= 3)) throw new Error("--enforce is required only with --through=3 through 13");
  const migrations = await readMigrations();
  if (migrations.length < through) throw new Error("Requested migration has not been supplied");
  const cluster = await startTestPostgres();
  try {
    const db = await createLegacyDatabase(cluster.adminUrl);
    try {
      // A shape-only rehearsal can pass after deleting or altering all prior content. Seed two
      // deterministic pre-expand records and compare byte-preserving fingerprints after the run.
      await db.sql`INSERT INTO public.daily_reports(report_date, full_report) VALUES ('2001-02-03', 'Synthetic legacy report')`;
      await db.sql`INSERT INTO public.notes(scope, content, source_key, deleted_at)
        VALUES ('personal', 'Synthetic tombstone', 'fixture:note', '2001-02-03 04:05:06+00')`;
      const fingerprint = async () => {
        const [row] = await db.sql`SELECT
          (SELECT jsonb_agg(to_jsonb(r) - ARRAY['user_id','scheduled_run_id'] ORDER BY r.id) FROM public.daily_reports r) AS reports,
          (SELECT jsonb_agg(to_jsonb(n) - 'user_id' ORDER BY n.id) FROM public.notes n) AS notes`;
        return JSON.stringify(row);
      };
      const before = await fingerprint();
      const applied = await runMigrations(db.sql, migrations, { through: 1 });
      const owner = { id: randomUUID(), email: "owner@example.invalid" };
      const sessionRoles = through >= 5 ? await makeFixtureSessionRoles(db.sql) : undefined;
      if (through >= 2) {
        // This is a newly created disposable DB. The backfill itself must never create or verify
        // an owner: provisioning and proving the real owner are separate operator decisions.
        await db.sql`INSERT INTO public.users (id,email,email_verified_at,role,status)
                     VALUES (${owner.id}, ${owner.email}, now(), 'admin', 'active')`;
        applied.push(...await runMigrations(db.sql, migrations, { through, owner, enforce, sessionRoles }));
      }
      const repeated = await runMigrations(db.sql, migrations, { through, owner, enforce, sessionRoles });
      if (repeated.length) throw new Error("Second run was not idempotent");
      if (before !== await fingerprint()) throw new Error("Historical fixture rows changed during rehearsal");
      const [scopes] = await db.sql`SELECT
        (SELECT user_id IS NOT DISTINCT FROM ${through >= 2 ? owner.id : null}::uuid FROM public.daily_reports) AS report_ok,
        (SELECT user_id IS NOT DISTINCT FROM ${through >= 2 ? owner.id : null}::uuid FROM public.notes) AS note_ok`;
      if (scopes.report_ok !== true || scopes.note_ok !== true) throw new Error("Historical fixture owner mismatch");
      if (through >= 10) {
        const [receipt] = await db.sql`SELECT scheduled_run_id IS NULL AS untouched FROM public.daily_reports`;
        if (receipt.untouched !== true) throw new Error("Legacy report must not acquire scheduled provenance");
      }
      console.log(`Disposable legacy fixture: ${applied.join(", ")}; repeat: 0 pending; report and tombstone preserved.`);
    } finally { await db.close(); }
  } finally { await cluster.stop(); }
}

try { await main(Bun.argv.slice(2)); }
catch (err) {
  // In particular, do not print PostgreSQL's error detail, which can contain row contents.
  const text = err instanceof Error && err.constructor === Error ? err.message : "Local migration rehearsal failed";
  console.error(text);
  process.exitCode = 1;
}
