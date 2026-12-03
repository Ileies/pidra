// Dashboard writer and pipeline reader agree on the real per-user PostgreSQL key under FORCE RLS.
import { afterAll, expect, test } from "bun:test";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { createTenantAppRole } from "./fixtures/tenant-app-role";
import { requireTenantId } from "../src/db/tenant-id";
import { setPrivateEnv } from "./fixtures/dashboard";

const adminUrl = process.env.PIDRA_TEST_DATABASE_URL;
if (!adminUrl) throw new Error("Run with bun run test:db");
const database = await createLegacyDatabase(adminUrl);
afterAll(database.close);
const migrations = await readMigrations();
const first = requireTenantId(crypto.randomUUID());
const second = requireTenantId(crypto.randomUUID());
const owner = { id: first, email: "alpha@example.test" };
await database.sql.unsafe("INSERT INTO user_settings (id,ui_language,content_language) VALUES (1,'en','de')");
await runMigrations(database.sql, migrations, { through: 1 });
await database.sql.unsafe(
  "INSERT INTO users (id,email,email_verified_at,role,status) VALUES ($1,$2,now(),'admin','active')", [first, owner.email],
);
await runMigrations(database.sql, migrations, { through: 4, owner, enforce: true });
await database.sql.unsafe("INSERT INTO users (id,email) VALUES ($1, 'beta@example.test')", [second]);
const { url } = await createTenantAppRole(database, { user_settings: ["SELECT", "INSERT", "UPDATE"] });
process.env.DATABASE_URL = url;
setPrivateEnv();

const { loadTenantLanguages, saveTenantLanguages } = await import("../dashboard/src/lib/server/tenantSettings");
const { loadTenantSettings } = await import("../src/settings/tenant-store");

test("reader preferences do not inherit another reader's defaults or edits", async () => {
  expect(await loadTenantLanguages(first)).toEqual({ uiLanguage: "en", contentLanguage: "de" });
  expect(await loadTenantSettings(second)).toEqual({ uiLanguage: "en", contentLanguage: "en" });
  await Promise.all([
    saveTenantLanguages(second, { contentLanguage: "es" }),
    saveTenantLanguages(second, { uiLanguage: "de" }),
  ]);
  expect(await loadTenantSettings(second)).toEqual({ uiLanguage: "de", contentLanguage: "es" });
  expect(await loadTenantSettings(first)).toEqual({ uiLanguage: "en", contentLanguage: "de" });
  await expect(saveTenantLanguages(second, { uiLanguage: "not-an-option" })).rejects.toThrow();
});
