// Operator-side account export: every row an account owns, as one JSON-lines file per table, read through the
// account's own scope (RLS plus an explicit `user_id` filter), so another account's rows cannot appear.
// Used by `scripts/accounts.ts export`.
// Tables come from the catalog (any public table with a `user_id` column); `OMITTED` names what is left out
// and why, and the manifest repeats it so the person receiving the export is told.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";

/** Credentials and derived binaries: a login secret is never handed out, and audio is regenerated from the report text. */
export const OMITTED_TABLES: Record<string, string> = {
  auth_credentials: "passkey public keys",
  auth_pin: "PIN hash",
  auth_sessions: "session digests",
  beta_access_grants: "one-time link digests",
  push_subscriptions: "browser push keys",
  report_audio: "spoken audio, regenerated from the report text",
};
/** Columns removed from tables that are otherwise exported. */
export const OMITTED_COLUMNS: Record<string, readonly string[]> = { email_accounts: ["password", "oauth_refresh_token"], user_settings: ["brave_api_key"] };

const IDENTIFIER = /^[a-z][a-z0-9_]*$/;

export interface ExportManifest {
  exportedAt: string;
  account: { user: string; email: string };
  tables: Record<string, number>;
  omittedTables: Record<string, string>;
  omittedColumns: Record<string, readonly string[]>;
}

/** Writes `<outDir>/<table>.jsonl` for every table the account has rows in, plus `manifest.json`. `outDir` is created private (0700). */
export async function exportAccount(user: TenantId, email: string, outDir: string, now = new Date()): Promise<ExportManifest> {
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const tables: Record<string, number> = {};
  await withPipelineUser(user, async (tx) => {
    // The scoped helper's 10 s statement cap is for request work; a large table is read in one statement here.
    await tx.execute(sql`SELECT pg_catalog.set_config('statement_timeout', '0', true)`);
    const found = await tx.execute<{ table_name: string }>(sql`
      SELECT c.table_name FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND c.column_name = 'user_id' AND t.table_type = 'BASE TABLE'
      ORDER BY c.table_name`);
    for (const { table_name: table } of found) {
      if (!IDENTIFIER.test(table) || table in OMITTED_TABLES) continue;
      const dropped = (OMITTED_COLUMNS[table] ?? []).map((column) => `'${column}'`).join(", ");
      // The explicit filter is the scope even where a table's row-level policy is not in force.
      const rows = await tx.execute<{ row: unknown }>(sql`${sql.raw(
        `SELECT to_jsonb(t)${dropped ? ` - ARRAY[${dropped}]` : ""} AS row FROM public."${table}" t WHERE t.user_id =`)} ${user}::uuid`);
      if (rows.length === 0) continue;
      writeFileSync(join(outDir, `${table}.jsonl`), rows.map((r) => JSON.stringify(r.row)).join("\n") + "\n", { mode: 0o600 });
      tables[table] = rows.length;
    }
  });
  const manifest: ExportManifest = {
    exportedAt: now.toISOString(), account: { user, email },
    tables, omittedTables: OMITTED_TABLES, omittedColumns: OMITTED_COLUMNS,
  };
  writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
  return manifest;
}
