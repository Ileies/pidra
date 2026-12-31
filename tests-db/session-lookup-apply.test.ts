// The generated superuser script that adds migrations 0005 and 0014 to a post-cutover database,
// run against a production-like layout (non-superuser owner, login acting as the owner).
import { afterAll, expect, test } from "bun:test";
import { SQL } from "bun";
import { runCutover, type CutoverOptions } from "../scripts/migrations/cutover";
import { createOwnedDatabase, createProdLikeRoles, grantBridgeParameter, loadAsOwner, uniqueProdRoles, urlAs } from "../scripts/migrations/prod-like";
import { readMigrations } from "../scripts/migrations/runner";
import { buildSessionLookupSql } from "../scripts/migrations/session-lookup";
import { assertThrowawayUrl } from "../scripts/lib/test-postgres";

const superuserUrl = process.env.PIDRA_TEST_SUPERUSER_URL ?? process.env.PIDRA_TEST_DATABASE_URL ?? "";
assertThrowawayUrl(superuserUrl);
const admin = new SQL(superuserUrl, { max: 2 });
const fixtureDdl = await Bun.file(new URL("../scripts/migrations/fixtures/legacy-f30ceeb.sql", import.meta.url)).text();
const fixtureRows = await Bun.file(new URL("./fixtures/legacy-ownership-rows.sql", import.meta.url)).text();
const migrations = await readMigrations();
const cleanups: Array<() => Promise<void>> = [];
afterAll(async () => {
  for (const c of cleanups.reverse()) await c().catch(() => {});
  await admin.close();
});

async function postCutover() {
  const roles = uniqueProdRoles();
  const db = `t_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  await createProdLikeRoles(admin, { roles });
  await grantBridgeParameter(admin, [roles.owner, roles.login]);
  await createOwnedDatabase(admin, db, "template0", roles.owner);
  const su = new SQL(urlAs(superuserUrl, "test", db), { max: 1 });
  await loadAsOwner(su, fixtureDdl, roles.owner);
  await su.unsafe(fixtureRows);
  const login = new SQL(urlAs(superuserUrl, roles.login, db), { max: 1 });
  const part = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
  const lookup = { definer: `sdef_${part}`, execute: `sexe_${part}` };
  cleanups.push(async () => {
    await login.close(); await su.close();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    for (const r of [roles.login, roles.owner, lookup.execute, lookup.definer]) {
      await admin.unsafe(`REVOKE SET ON PARAMETER app.user_id FROM ${r}`).catch(() => {});
      await admin.unsafe(`DROP ROLE IF EXISTS ${r}`).catch(() => {});
    }
  });
  const options: CutoverOptions = {
    expectDb: db, expectUser: roles.owner, expectSessionUser: roles.login, ownerEmail: "owner@example.invalid",
    bridgeRoles: [roles.owner, roles.login], skip: [5], dryRun: false, log: () => {},
  };
  const report = await runCutover(login, options);
  // Production state after the bridge is removed: the owner scopes itself per request.
  return { db, roles, su, login, lookup, ownerId: report.ownerId, script: buildSessionLookupSql({ expectDb: db, appRoles: [roles.owner], ...lookup, migrations }) };
}

test("the script adds the lookup, records it in the ledger and grants only EXECUTE to the app role", async () => {
  const env = await postCutover();
  await env.su.unsafe(env.script);
  const ledger = await env.su`SELECT version FROM schema_migrations ORDER BY version`;
  expect(ledger.map((r) => r.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
  expect(await env.su`SELECT version FROM schema_migration_skips`).toHaveLength(0);

  const app = new SQL(urlAs(superuserUrl, env.roles.owner, env.db), { max: 1 });
  try {
    await app.begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${env.ownerId}, true)`;
      await tx`INSERT INTO auth_credentials (user_id, credential_id, rp_id, public_key) VALUES (${env.ownerId}::uuid, 'cred-owner', 'example.test', 'k')`;
    });
    const [found] = await app`SELECT user_id FROM pidra_auth.resolve_credential('cred-owner', 'example.test')`;
    expect(found.user_id).toBe(env.ownerId);
    const [created] = await app`SELECT pidra_auth.create_account('reader@example.test') AS id`;
    expect((await app`SELECT email FROM pidra_auth.list_accounts() WHERE user_id = ${created.id}::uuid`).map((r) => r.email)).toEqual(["reader@example.test"]);
    // Table reads stay scoped (the fixture still carries the owner pin), and the role cannot become the function owner.
    expect(await app`SELECT count(*)::int AS n FROM users WHERE email = 'reader@example.test'`).toEqual([{ n: 0 }]);
    await expect(app.unsafe(`SET ROLE ${env.lookup.definer}`)).rejects.toBeDefined();
  } finally { await app.close(); }
});

/** psql with ON_ERROR_STOP ends the session on the first error; a pooled connection must roll back instead. */
async function refused(su: SQL, script: string): Promise<string> {
  try { await su.unsafe(script); } catch (e) {
    await su.unsafe("ROLLBACK");
    return (e as Error).message;
  }
  throw new Error("the script was expected to fail");
}

test("a second run, a wrong database name and a missing app role change nothing", async () => {
  const env = await postCutover();
  await env.su.unsafe(env.script);
  expect(await refused(env.su, env.script)).toContain("already exists");
  const fresh = await postCutover();
  const wrongDb = buildSessionLookupSql({ expectDb: "pidra", appRoles: [fresh.roles.owner], ...fresh.lookup, migrations });
  expect(await refused(fresh.su, wrongDb)).toContain("wrong database");
  const noRole = buildSessionLookupSql({ expectDb: fresh.db, appRoles: ["no_such_role_x"], ...fresh.lookup, migrations });
  expect(await refused(fresh.su, noRole)).toContain("unknown app role");
  expect(await fresh.su`SELECT to_regnamespace('pidra_auth') IS NULL AS none, (SELECT count(*)::int FROM pg_roles WHERE rolname IN (${fresh.lookup.definer}, ${fresh.lookup.execute})) AS roles`)
    .toEqual([{ none: true, roles: 0 }]);
});

test("the generator refuses unsafe or overlapping role names", () => {
  const base = { expectDb: "pidra", appRoles: ["pidra"], migrations };
  expect(() => buildSessionLookupSql({ ...base, appRoles: ["pidra; DROP"] })).toThrow("Unsafe role");
  expect(() => buildSessionLookupSql({ ...base, appRoles: [] })).toThrow("at least one");
  expect(() => buildSessionLookupSql({ ...base, definer: "x_role", execute: "x_role" })).toThrow("differ");
  expect(() => buildSessionLookupSql({ ...base, appRoles: ["pidra_session_execute"] })).toThrow("differ");
});
