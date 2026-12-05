/**
 * A throwaway local Postgres for `tests-db/`: initdb in a temp dir, fsync off, schema loaded into a
 * template database `tpl` that every test file clones. Used by `scripts/check-db-tests.ts` (the
 * `db tests` check step) and by `tests-db/fixtures/database.ts`, which shares `assertThrowawayUrl`.
 * Never touches any database that is not the one started here; see the db tests section of docs/operations.md.
 *
 * Layouts. Default: the template comes from `drizzle-kit export` (the tenant shape the code declares) and
 * every connection is the harness superuser. Owner bridge: `PIDRA_TEST_LAYOUT=owner-bridge bun run test:db`
 * builds the template as production will look after the cutover instead: the immutable legacy fixture, migrations
 * 0001-0014 without 0005 and 0014 and the owner bridge, applied by `runCutover` as a login acting as a non-superuser table
 * owner. Test files then connect as that owner (`adminUrl` names it), so forced RLS is enforced and legacy
 * code runs owner-scoped; `superuserUrl` stays available for harness work. Tests that build their own
 * superuser-only fixtures (roles, other databases) fail in this layout and are expected to.
 */
import { $, SQL } from "bun";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { runCutover } from "../migrations/cutover";
import { readMigrations } from "../migrations/runner";
import { createOwnedDatabase, createProdLikeRoles, grantBridgeParameter, loadAsOwner, PROD_LOGIN_ROLE, PROD_OWNER_ROLE, urlAs } from "../migrations/prod-like";

export const TEMPLATE = "tpl";
/** The fixed owner of the owner-bridge template; legacy inserts without user_id land on this account. */
export const BRIDGE_OWNER_ID = "00000000-0000-4000-8000-0000000000b0";
const ROOT = join(import.meta.dir, "..", "..");
const DIR_PREFIX = "pidra-pgtest.";

export type TestLayout = "tenant" | "owner-bridge";
export function testLayout(env: Record<string, string | undefined> = process.env): TestLayout {
  const v = env.PIDRA_TEST_LAYOUT;
  if (v === undefined || v === "" || v === "tenant") return "tenant";
  if (v === "owner-bridge") return "owner-bridge";
  throw new Error(`PIDRA_TEST_LAYOUT must be unset, "tenant" or "owner-bridge"`);
}

export interface TestPostgres {
  /** Login URL on the `postgres` database used for clones: the superuser, or the table-owning role in the owner-bridge layout. */
  adminUrl: string;
  /** Always the superuser, for harness setup. */
  superuserUrl: string;
  /** Directory of the Postgres binaries in use (`pg_restore`, `psql`, ...). */
  binDir: string;
  stop(): Promise<void>;
}

/**
 * The hard rule: a URL is acceptable only when it points at this machine (loopback or a unix
 * socket) and, when it names a database, that name is a throwaway one (`t_*`, `*_test`, or the
 * maintenance database `postgres` that clones are created from).
 */
export function assertThrowawayUrl(raw: string): void {
  const url = new URL(raw);
  const local = ["127.0.0.1", "localhost", "::1", "[::1]", ""].includes(url.hostname);
  const database = decodeURIComponent(url.pathname.slice(1));
  const throwaway = database === "postgres" || database === TEMPLATE || database.startsWith("t_") || database.endsWith("_test");
  if (!local || !throwaway) throw new Error(`refusing to use ${url.hostname || "(socket)"}/${database}: tests only run against the local throwaway Postgres`);
}

/** Directory holding `initdb`, `pg_ctl`: PATH first, then nixpkgs. Never a silent skip. */
async function binDir(): Promise<string> {
  const onPath = Bun.which("initdb");
  if (onPath) return dirname(onPath);
  const built = await $`nix build --no-link --print-out-paths nixpkgs#postgresql_17`.quiet().nothrow();
  for (const out of built.stdout.toString().split("\n")) {
    if (out && existsSync(join(out, "bin", "initdb"))) return join(out, "bin");
  }
  throw new Error("no Postgres binaries found: put initdb/pg_ctl on PATH or install nix (`nix shell nixpkgs#postgresql_17`)");
}

async function freePort(): Promise<number> {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  return port;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Removes what a killed earlier run left behind: dead ones at once, live ones after 30 minutes. A dir
 * with no `postmaster.pid` yet is another run still inside `initdb`, so it is left for 10 minutes;
 * removing it under that run makes `initdb` abort (and the desktop report a Postgres crash).
 */
function sweepStale(): void {
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(DIR_PREFIX)) continue;
    const dir = join(tmpdir(), name);
    try {
      const age = Date.now() - statSync(dir).mtimeMs;
      let pid = Number.NaN;
      try {
        pid = Number.parseInt(readFileSync(join(dir, "data", "postmaster.pid"), "utf8"), 10);
      } catch {}
      if (Number.isNaN(pid)) {
        if (age < 10 * 60_000) continue;
      } else if (alive(pid)) {
        if (age < 30 * 60_000) continue;
        process.kill(pid, "SIGQUIT");
      }
    } catch {
      continue;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

async function exportDdl(): Promise<string> {
  const out = await $`bun x drizzle-kit export --dialect postgresql --schema src/db/schema/index.ts --sql`.cwd(ROOT).quiet();
  return out.stdout.toString();
}

/** Legacy fixture as the owner role, then the production cutover as the acting login, exactly like the live database. */
async function buildOwnerBridgeTemplate(superuserUrl: string): Promise<void> {
  const admin = new SQL(superuserUrl, { max: 1 });
  try {
    await createProdLikeRoles(admin, { createdb: true });
    await grantBridgeParameter(admin);
    await createOwnedDatabase(admin, TEMPLATE);
  } finally { await admin.close(); }
  const su = new SQL(urlAs(superuserUrl, "test", TEMPLATE), { max: 1 });
  try {
    await loadAsOwner(su, await Bun.file(join(ROOT, "scripts/migrations/fixtures/legacy-f30ceeb.sql")).text());
  } finally { await su.close(); }
  const login = new SQL(urlAs(superuserUrl, PROD_LOGIN_ROLE, TEMPLATE), { max: 1 });
  try {
    await runCutover(login, {
      expectDb: TEMPLATE, expectUser: PROD_OWNER_ROLE, expectSessionUser: PROD_LOGIN_ROLE,
      ownerEmail: "bridge-owner@example.invalid", ownerId: BRIDGE_OWNER_ID,
      bridgeRoles: [PROD_OWNER_ROLE, PROD_LOGIN_ROLE], skip: [5], dryRun: false, log: () => {},
    });
  } finally { await login.close(); }
}

/** The two no-login roles every default-layout clone's `pidra_auth` functions belong to (cluster-wide, harness only). */
export const TEST_SESSION_ROLES = { definer: "pidra_test_session_definer", execute: "pidra_test_session_execute" } as const;

/**
 * Migrations 0005 and 0014 on the default-layout template, so the dashboard's session and passkey
 * lookups (`pidra_auth.*`) exist in every clone like in production. Tests connect as the harness
 * superuser, which may execute them; a test that wants the real least-privilege path grants
 * `TEST_SESSION_ROLES.execute` to its own login.
 */
async function installSessionLookup(template: SQL): Promise<void> {
  const files = (await readMigrations()).filter((m) => m.version === 5 || m.version === 14);
  await template.begin(async (tx) => {
    for (const role of Object.values(TEST_SESSION_ROLES)) {
      await tx.unsafe(`CREATE ROLE ${role} NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`);
    }
    await tx`SELECT set_config('pidra.migration_enforce', 'on', true),
                    set_config('pidra.migration_session_definer', ${TEST_SESSION_ROLES.definer}, true),
                    set_config('pidra.migration_session_execute', ${TEST_SESSION_ROLES.execute}, true)`;
    for (const file of files) await tx.unsafe(file.sql);
  });
}

/** `template: false` starts a bare cluster (no `tpl`) for tooling that restores its own data, like the prod-copy rehearsal. */
export async function startTestPostgres(opts: { template?: boolean } = {}): Promise<TestPostgres> {
  sweepStale();
  const bin = await binDir();
  const dir = mkdtempSync(join(tmpdir(), DIR_PREFIX));
  // Unix sockets allow ~107 bytes, so the socket directory stays short.
  const sockets = mkdtempSync("/tmp/pgs.");
  const data = join(dir, "data");
  const port = await freePort();
  let started = false;

  const stop = async () => {
    if (started) await $`${join(bin, "pg_ctl")} -D ${data} -m immediate -w stop`.quiet().nothrow();
    rmSync(dir, { recursive: true, force: true });
    rmSync(sockets, { recursive: true, force: true });
  };

  try {
    await $`${join(bin, "initdb")} -D ${data} -U test --auth=trust --no-sync --no-locale -E UTF8`.quiet();
    const options = `-p ${port} -k ${sockets} -c listen_addresses=127.0.0.1 -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c shared_buffers=32MB -c max_connections=400`;
    await $`${join(bin, "pg_ctl")} -D ${data} -l ${join(dir, "log")} -w -o ${options} start`.quiet();
    started = true;

    const superuserUrl = `postgres://test@127.0.0.1:${port}/postgres`;
    if (opts.template === false) return { adminUrl: superuserUrl, superuserUrl, binDir: bin, stop };
    if (testLayout() === "owner-bridge") {
      await buildOwnerBridgeTemplate(superuserUrl);
      return { adminUrl: urlAs(superuserUrl, PROD_OWNER_ROLE), superuserUrl, binDir: bin, stop };
    }
    const admin = new SQL(superuserUrl);
    await admin.unsafe(`create database ${TEMPLATE}`);
    await admin.close();
    const template = new SQL(`postgres://test@127.0.0.1:${port}/${TEMPLATE}`);
    await template.unsafe(await exportDdl());
    // DDL kept out of the Drizzle schema on purpose (the generated search columns); see the file.
    await template.unsafe(await Bun.file(join(ROOT, "src/db/search-columns.sql")).text());
    await installSessionLookup(template);
    await template.close();
    return { adminUrl: superuserUrl, superuserUrl, binDir: bin, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}
