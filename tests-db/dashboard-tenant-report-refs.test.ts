// The same untrusted list of report references must resolve to different subsets for two readers,
// both in an additive schema without policies and after RLS is enabled. No app routes are enabled.
import { afterAll, expect, test } from "bun:test";
import { requireTenantId, type TenantId } from "../src/db/tenant-id";
import { setPrivateEnv } from "./fixtures/dashboard";
import { BRIDGE_OWNER_ID, useTestDatabase } from "./fixtures/database";

const { sql: admin, url } = await useTestDatabase();
const a = requireTenantId(crypto.randomUUID());
const b = requireTenantId(crypto.randomUUID());
const ownA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ownB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const old = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const role = `test_refs_${crypto.randomUUID().replaceAll("-", "")}`;
await admin`INSERT INTO users (id, email) VALUES (${a}, 'alpha@example.test'), (${b}, 'beta@example.test')`;
await admin`INSERT INTO extractions (id, user_id, run_date) VALUES
  (${ownA}, ${a}, '2026-01-03'), (${ownB}, ${b}, '2026-01-03'), (${old}, ${BRIDGE_OWNER_ID}, '2026-01-03')`;
await admin.unsafe(`
  CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS;
  GRANT SELECT (id,user_id) ON public.extractions TO ${role};
`);

const appUrl = new URL(url);
appUrl.username = role;
process.env.DATABASE_URL = appUrl.href;
setPrivateEnv();
const { resolveTenantReportRefs: resolve } = await import("../dashboard/src/lib/server/tenantReportRefs");
const { sql } = await import("../dashboard/src/lib/server/postgres");
afterAll(async () => { await sql().end(); });

const refs = [ownA.toUpperCase(), ownB, old, ownB, "bad reference", crypto.randomUUID()];
const checkBoth = async () => {
  const [ours, theirs] = await Promise.all([resolve(a, refs), resolve(b, refs)]);
  expect(ours).toEqual(new Set([ownA.toUpperCase()]));
  expect(theirs).toEqual(new Set([ownB]));
};

test("requires a verified account even when the candidate set is empty", async () => {
  await expect(resolve(null as unknown as TenantId, [])).rejects.toThrow("identity");
  expect(await resolve(a, ["invalid"])).toEqual(new Set());
});

test("explicit owner predicate works without RLS and continues to work with the database backstop", async () => {
  await checkBoth();
  await admin.unsafe(`
    ALTER TABLE public.extractions ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.extractions FORCE ROW LEVEL SECURITY;
    CREATE POLICY tenant_owner ON public.extractions
      USING (user_id = nullif(current_setting('app.user_id', true),'')::uuid);
  `);
  await checkBoth();
});
