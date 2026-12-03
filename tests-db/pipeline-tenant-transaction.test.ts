// Real pipeline adapter: tenant identity is bound to the short-lived transaction, not the pool.
import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { useTestDatabase } from "./fixtures/database";
import { requireTenantId, type TenantId } from "../src/db/tenant-id";

const { url, sql: admin } = await useTestDatabase();
const first = requireTenantId("b10108bc-88c9-414b-9e4c-c6c3e6466040");
const second = requireTenantId("a10108bc-88c9-414b-9e4c-c6c3e6466020");
const role = `tenant_adapter_${crypto.randomUUID().replaceAll("-", "")}`;
await admin.unsafe(`
  CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS;
  CREATE TABLE tenant_tx_items (user_id uuid NOT NULL, label text NOT NULL);
  INSERT INTO tenant_tx_items VALUES ('${first}', 'first'), ('${second}', 'second');
  ALTER TABLE tenant_tx_items ENABLE ROW LEVEL SECURITY;
  ALTER TABLE tenant_tx_items FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_only ON tenant_tx_items TO ${role}
    USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
    WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
  GRANT SELECT, INSERT ON tenant_tx_items TO ${role};
`);
const restricted = new URL(url);
restricted.username = role;
process.env.DATABASE_URL = restricted.href;
const { db } = await import("../src/db");
const { withPipelineUser } = await import("../src/db/tenant");

const labels = (user: TenantId) => withPipelineUser(user,
  async (tx) => (await tx.execute<{ label: string }>(sql`SELECT label FROM tenant_tx_items ORDER BY label`)).map((r) => r.label),
);

test("explicit account identity isolates data and a raw unscoped pool query sees nothing", async () => {
  expect(await Promise.all([labels(first), labels(second)])).toEqual([["first"], ["second"]]);
  expect(await db.execute(sql`SELECT label FROM tenant_tx_items`)).toHaveLength(0);
});

test("rollback cannot leak a write or commit a transaction-local identity", async () => {
  await expect(withPipelineUser(first, async (tx) => {
    await tx.execute(sql`INSERT INTO tenant_tx_items VALUES (${first}, 'rollback')`);
    throw new Error("cancel fixture transaction");
  })).rejects.toThrow("cancel fixture transaction");
  expect(await labels(first)).toEqual(["first"]);
  expect(await labels(second)).toEqual(["second"]);
});

test("claim syntax is normalized, while missing, nil and malformed values fail before work runs", async () => {
  expect(requireTenantId(first.toUpperCase())).toBe(first);
  for (const invalid of ["", "public", "00000000-0000-0000-0000-000000000000", null]) {
    const work = async () => { throw new Error("must not reach transaction callback"); };
    await expect(withPipelineUser(invalid as TenantId, work)).rejects.toThrow("A valid account identity is required");
  }
});

test("model work happens after the database unit commits", async () => {
  await withPipelineUser(first, async (tx) => {
    await tx.execute(sql`INSERT INTO tenant_tx_items VALUES (${first}, 'committed')`);
  });
  const provider = Promise.withResolvers<string>();
  const simulatedPipeline = provider.promise.then(() => labels(first));
  expect(await labels(first)).toEqual(["committed", "first"]);
  expect(await labels(second)).toEqual(["second"]);
  provider.resolve("synthetic response");
  expect(await simulatedPipeline).toEqual(["committed", "first"]);
});

test("superuser-like scope bypass is rejected even when the caller provides a real identity", async () => {
  await admin.unsafe("ALTER ROLE " + role + " BYPASSRLS");
  try {
    await expect(labels(first)).rejects.toThrow("The scoped database role must not bypass row-level security");
  } finally { await admin.unsafe("ALTER ROLE " + role + " NOBYPASSRLS"); }
});
