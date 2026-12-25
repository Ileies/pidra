#!/usr/bin/env bun
/**
 * Backup of every account, taken from this machine so the copy lives off the database host:
 * streams `pg_dump --enable-row-security --format=custom` from pronix over ssh (a superuser reads all
 * accounts; plain `pg_dump` as the app role sees none), keeps it private (0600), proves it restores by
 * loading it into a throwaway local cluster, saves the server's `.env` (the one thing outside the database that
 * nothing else can replace) encrypted next to it, and deletes scheduled backups of either kind beyond `--keep`.
 *
 *   bun run backup [--host home] [--db pidra] [--dir ~/backups/pidra] [--keep 14] [--no-verify]
 *
 * Needs ssh access with passwordless `sudo -u postgres` on the host, and Postgres binaries here (PATH or nix)
 * for the restore check. Exits non-zero if the dump or the restore check fails: a failed dump is deleted, a dump
 * the check rejected is kept as `*.unverified.dump` (never pruned, never counted).
 * The dump is not encrypted by this script: put `--dir` on an encrypted disk (docs/operations.md, "Backups").
 * The `.env` copy always is, with age to the public key in `PIDRA_BACKUP_AGE_RECIPIENT`, and never reaches this
 * disk in plaintext. Without that variable the run still makes the dump, then exits non-zero.
 * Read a copy back with `age -d -i <identity file> pidra-env-<stamp>.age`.
 */
import { $, SQL } from "bun";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { startTestPostgres } from "./lib/test-postgres";
import { backupFileName, expiredBackups, settingsFileName, settingsProblem } from "./lib/backup";

const argv = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
  const at = argv.indexOf(name);
  return at >= 0 && argv[at + 1] ? argv[at + 1]! : fallback;
};
const HOST = flag("--host", "home");
const DB = flag("--db", "pidra");
const DIR = flag("--dir", process.env.PIDRA_BACKUP_DIR ?? join(homedir(), "backups", "pidra"));
const KEEP = Number(flag("--keep", "14"));
const VERIFY = !argv.includes("--no-verify");
/** Where the units on the host read their settings (`REMOTE_ROOT` in scripts/deploy.ts). */
const REMOTE_ENV = "/var/www/pidra/.env";
const RECIPIENT = process.env.PIDRA_BACKUP_AGE_RECIPIENT?.trim();
if (!/^[A-Za-z0-9._-]+$/.test(HOST) || !/^[a-z][a-z0-9_]*$/.test(DB)) throw new Error("--host and --db must be plain names");
expiredBackups([], KEEP); // validates --keep before anything is written

const t0 = performance.now();
const say = (line: string) => console.log(`[${((performance.now() - t0) / 1000).toFixed(1)}s] ${line}`);
const mb = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`;

/** The host's `psql` as the postgres superuser, one value back. The query goes over stdin: ssh joins its arguments unquoted, so the remote shell would expand `count(*)`. */
async function liveValue(query: string): Promise<string> {
  const out = await $`ssh ${HOST} sudo -u postgres psql -X -At -v ON_ERROR_STOP=1 -d ${DB} < ${new Response(query)}`.quiet();
  return out.stdout.toString().trim();
}

async function dump(file: string): Promise<void> {
  const proc = Bun.spawn(["ssh", HOST, "sudo", "-u", "postgres", "pg_dump", "--enable-row-security", "--format=custom", DB], {
    stdout: Bun.file(file), stderr: "pipe",
  });
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`pg_dump over ssh failed (exit ${code}): ${err.trim().split("\n").slice(-2).join(" | ").slice(0, 200)}`);
  chmodSync(file, 0o600);
}

/** Restores the dump into a throwaway cluster and compares what it holds with the live database. */
async function verify(file: string): Promise<void> {
  const cluster = await startTestPostgres({ template: false });
  try {
    const admin = new SQL(cluster.superuserUrl, { max: 1 });
    const target = cluster.superuserUrl.replace(/\/postgres$/, "/restored");
    // Policies and function owners name cluster-level roles the dump does not carry (the session-lookup
    // roles): create each one the restore reports missing, then try again. Any other error fails the check.
    for (let attempt = 0; ; attempt++) {
      await admin.unsafe("DROP DATABASE IF EXISTS restored");
      await admin.unsafe("CREATE DATABASE restored");
      const res = await $`${join(cluster.binDir, "pg_restore")} --no-owner --no-privileges --exit-on-error -d ${target} ${file}`.quiet().nothrow();
      if (res.exitCode === 0) break;
      const stderr = res.stderr.toString();
      const missing = /role "([a-z][a-z0-9_]{0,62})" does not exist/.exec(stderr)?.[1];
      if (missing && attempt < 8) {
        await admin.unsafe(`CREATE ROLE ${missing} NOLOGIN`);
        continue;
      }
      const lines = stderr.split("\n").filter((l) => /error/.test(l)).slice(0, 3).map((l) => l.slice(0, 120));
      throw new Error(`restore check failed (exit ${res.exitCode}): ${lines.join(" | ")}`);
    }
    const probe = new SQL(target, { max: 1 });
    const [restored] = await probe`SELECT (SELECT count(*) FROM public.users)::int AS users,
      (SELECT count(*) FROM pg_tables WHERE schemaname = 'public')::int AS tables`;
    const live = { users: Number(await liveValue("SELECT count(*) FROM public.users")), tables: Number(await liveValue("SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")) };
    await probe.close();
    await admin.close();
    // The account count may differ by a sign-up or deletion since the dump; the table count and an empty restore may not.
    if (restored.tables !== live.tables || restored.users < 1) {
      throw new Error(`restored ${restored.users} accounts and ${restored.tables} tables, the database has ${live.users} and ${live.tables}`);
    }
    say(`restore check passed: ${restored.users} accounts restored (${live.users} now), ${restored.tables} tables`);
  } finally {
    await cluster.stop();
  }
}

/** The `age` binary: PATH first, then nixpkgs, like the Postgres binaries of the restore check. */
async function ageBinary(): Promise<string> {
  const onPath = Bun.which("age");
  if (onPath) return onPath;
  const built = await $`nix build --no-link --print-out-paths nixpkgs#age`.quiet().nothrow();
  const found = built.stdout.toString().split("\n").map((out) => join(out, "bin", "age")).find((path) => existsSync(path));
  if (!found) throw new Error("no age binary found: put age on PATH or install nix");
  return found;
}

/** Saves the host's `.env` encrypted. The plaintext goes from ssh through this process into age, never to a file or the log. */
async function saveSettings(file: string): Promise<void> {
  if (!RECIPIENT) throw new Error("PIDRA_BACKUP_AGE_RECIPIENT is not set (an age public key, see .env.example)");
  if (!/^age1[a-z0-9]+$/.test(RECIPIENT)) throw new Error("PIDRA_BACKUP_AGE_RECIPIENT is not an age public key");
  const age = await ageBinary();
  const read = await $`ssh ${HOST} sudo cat ${REMOTE_ENV}`.quiet().nothrow();
  if (read.exitCode !== 0) throw new Error(`reading ${REMOTE_ENV} over ssh failed (exit ${read.exitCode})`);
  const problem = settingsProblem(read.stdout.toString());
  if (problem) throw new Error(`${REMOTE_ENV} was not saved: ${problem}`);
  const sealed = await $`${age} -r ${RECIPIENT} < ${read.stdout}`.quiet().nothrow();
  if (sealed.exitCode !== 0 || !sealed.stdout.toString("latin1").startsWith("age-encryption.org/")) throw new Error(`age failed (exit ${sealed.exitCode})`);
  writeFileSync(file, sealed.stdout, { mode: 0o600 });
}

mkdirSync(DIR, { recursive: true, mode: 0o700 });
const file = join(DIR, backupFileName(new Date()));
say(`dumping ${DB} from ${HOST}`);
try {
  await dump(file);
} catch (error) {
  if (existsSync(file)) rmSync(file);
  console.error(`backup failed: ${(error as Error).message}`);
  process.exit(1);
}
say(`wrote ${file} (${mb(statSync(file).size)})`);
if (VERIFY) {
  try {
    await verify(file);
  } catch (error) {
    // Kept, under a name retention never touches, in case the check itself (not the dump) was at fault.
    renameSync(file, file.replace(/\.dump$/, ".unverified.dump"));
    console.error(`backup NOT verified, kept as ${file.replace(/\.dump$/, ".unverified.dump")}: ${(error as Error).message}`);
    process.exit(1);
  }
}
const settingsFile = join(DIR, settingsFileName(new Date()));
try {
  await saveSettings(settingsFile);
} catch (error) {
  console.error(`the dump is saved, the settings are NOT: ${(error as Error).message}`);
  process.exit(1);
}
say(`wrote ${settingsFile} (encrypted settings)`);
for (const name of expiredBackups(readdirSync(DIR), KEEP)) {
  rmSync(join(DIR, name));
  say(`removed ${name} (beyond the newest ${KEEP})`);
}
