// Both fresh and migrated users stay on their own approved prompt versions.
import { afterAll, expect, test } from "bun:test";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { createTenantAppRole } from "./fixtures/tenant-app-role";
import { requireTenantId } from "../src/db/tenant-id";

const adminUrl = process.env.PIDRA_TEST_DATABASE_URL;
if (!adminUrl) throw new Error("Run with bun run test:db");
const database = await createLegacyDatabase(adminUrl);
afterAll(database.close);
const migrations = await readMigrations();
const first = requireTenantId(crypto.randomUUID());
const second = requireTenantId(crypto.randomUUID());
const owner = { id: first, email: "alpha@example.test" };
const neutral = "Summarize the synthetic message.";

await database.sql.unsafe("INSERT INTO prompt_versions (version,section,prompt_text,active) "
  + "VALUES (2,'extraction','reader-specific legacy prompt',true), (3,'extraction','not approved yet',false)");
await runMigrations(database.sql, migrations, { through: 1 });
await database.sql.unsafe(
  "INSERT INTO users (id,email,email_verified_at,role,status) VALUES ($1,$2,now(),'admin','active')", [first, owner.email],
);
await runMigrations(database.sql, migrations, { through: 4, owner, enforce: true });
await database.sql.unsafe("INSERT INTO users (id,email) VALUES ($1, 'beta@example.test')", [second]);
const { url } = await createTenantAppRole(database, { prompt_versions: ["SELECT"] });
process.env.DATABASE_URL = url;

const { resolveTenantPrompt } = await import("../src/ai/tenant-prompt-store");

test("owner of an active inherited version sees it; new reader only gets supplied neutral default", async () => {
  expect(await resolveTenantPrompt(first, "extraction", neutral)).toMatchObject({
    source: "owner_override", version: 2, text: "reader-specific legacy prompt",
  });
  expect(await resolveTenantPrompt(second, "extraction", neutral)).toMatchObject({
    source: "neutral_default", version: null, text: neutral,
  });
  await expect(resolveTenantPrompt(second, "extraction", "")).rejects.toThrow("A reviewed neutral prompt is required");
});
