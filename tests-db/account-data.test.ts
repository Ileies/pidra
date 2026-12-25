// Account export and deletion against real SQL: the export holds only the account's own rows and never a
// credential, and the generated deletion script (run as the superuser, like the operator does) removes one
// account completely, leaves every other account untouched and refuses an admin or the wrong database.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRIDGE_OWNER_ID, superuserSql, useTestDatabase } from "./fixtures/database";
import { requireTenantId } from "../src/db/tenant-id";

const database = await useTestDatabase();
const su = superuserSql(database);
const { exportAccount } = await import("../src/auth/account-export");
const { buildAccountDeletionSql } = await import("../src/auth/account-deletion");

const newUser = async (email: string, role = "user") => {
  const id = requireTenantId(crypto.randomUUID());
  await su`insert into users (id, email, email_verified_at, role) values (${id}, ${email}, now(), ${role})`;
  return id;
};
/** Rows in a spread of tables: content, a credential, a mailbox with a secret, a session and a note revision chain. */
const seed = async (user: string, tag: string) => {
  await su`insert into notes (user_id, content, scope) values (${user}, ${`note of ${tag}`}, 'global')`;
  await su`insert into email_accounts (user_id, label, host, account_user, password) values (${user}, 'Main', 'imap.example.test', ${tag}, 'ciphertext-secret')`;
  await su`insert into user_settings (user_id, brave_api_key) values (${user}, 'ciphertext-secret')`;
  await su`insert into auth_pin (user_id, pin_hash) values (${user}, 'argon-hash-secret')`;
  await su`insert into auth_credentials (user_id, credential_id, rp_id, public_key) values (${user}, ${`cred-${tag}`}, 'example.test', 'pk-secret')`;
  await su`insert into auth_sessions (user_id, id, expires_at) values (${user}, ${`session-${tag}`}, now() + interval '1 day')`;
  const [run] = await su`insert into pipeline_runs (user_id, run_date, status) values (${user}, '2026-10-05', 'completed') returning id`;
  await su`insert into pipeline_run_steps (user_id, id, run_id, step, started_at) values (${user}, gen_random_uuid(), ${run!.id}, 'x', now())`;
};
const countFor = async (user: string): Promise<number> => {
  const tables = await su`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'user_id'`;
  let total = 0;
  for (const { table_name } of tables) total += (await su.unsafe(`select count(*)::int n from public."${table_name}" where user_id = '${user}'`))[0]!.n;
  return total;
};

describe("export", () => {
  test("holds the account's rows only, no credential, no mailbox password and no Brave key, and says what it left out", async () => {
    const mine = await newUser("export-mine@example.test");
    const theirs = await newUser("export-theirs@example.test");
    await seed(mine, "mine");
    await seed(theirs, "theirs");
    const dir = mkdtempSync(join(tmpdir(), "pidra-export-"));
    try {
      const manifest = await exportAccount(mine, "export-mine@example.test", join(dir, "out"));
      const out = join(dir, "out");
      expect(manifest.tables).toMatchObject({ notes: 1, email_accounts: 1, pipeline_runs: 1, pipeline_run_steps: 1 });
      expect(readdirSync(out)).not.toContain("auth_credentials.jsonl");
      expect(readdirSync(out)).not.toContain("auth_pin.jsonl");
      expect(readdirSync(out)).not.toContain("auth_sessions.jsonl");
      expect(Object.keys(manifest.omittedTables)).toEqual(expect.arrayContaining(["auth_pin", "auth_credentials", "auth_sessions"]));

      const everything = readdirSync(out).map((f) => readFileSync(join(out, f), "utf8")).join("\n");
      expect(everything).toContain("note of mine");
      expect(everything).not.toContain("theirs");
      expect(everything).not.toContain("ciphertext-secret");
      expect(everything).not.toContain("argon-hash-secret");
      const mailbox = JSON.parse(readFileSync(join(out, "email_accounts.jsonl"), "utf8").trim());
      expect(mailbox.host).toBe("imap.example.test");
      expect("password" in mailbox).toBe(false);
      expect((statSync(join(out, "notes.jsonl")).mode & 0o777).toString(8)).toBe("600");
      expect(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")).account.email).toBe("export-mine@example.test");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an OAuth mailbox is exported without its refresh token", async () => {
    const mine = await newUser("export-oauth@example.test");
    await su`insert into email_accounts (user_id, label, host, account_user, password, auth_kind, oauth_refresh_token)
      values (${mine}, 'Gmail', 'imap.gmail.com', 'jane@gmail.test', null, 'google', 'ciphertext-refresh-secret')`;
    const dir = mkdtempSync(join(tmpdir(), "pidra-export-"));
    try {
      const manifest = await exportAccount(mine, "export-oauth@example.test", join(dir, "out"));
      expect(manifest.omittedColumns.email_accounts).toEqual(expect.arrayContaining(["password", "oauth_refresh_token"]));
      const raw = readFileSync(join(dir, "out", "email_accounts.jsonl"), "utf8");
      expect(raw).not.toContain("ciphertext-refresh-secret");
      const mailbox = JSON.parse(raw.trim());
      expect(mailbox).toMatchObject({ host: "imap.gmail.com", auth_kind: "google" });
      expect("oauth_refresh_token" in mailbox).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an account with no data exports an empty manifest", async () => {
    const empty = await newUser("export-empty@example.test");
    const dir = mkdtempSync(join(tmpdir(), "pidra-export-"));
    try {
      expect((await exportAccount(empty, "export-empty@example.test", join(dir, "o"))).tables).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("deletion script", () => {
  const run = (sql: string) => su.unsafe(sql);

  test("removes the account and every row it owns, and nobody else's", async () => {
    const gone = await newUser("delete-me@example.test");
    const kept = await newUser("keep-me@example.test");
    await seed(gone, "gone");
    await seed(kept, "kept");
    const before = await countFor(kept);
    expect(await countFor(gone)).toBeGreaterThan(5);

    await run(buildAccountDeletionSql({ user: gone, expectDb: database.name }));

    expect(await countFor(gone)).toBe(0);
    expect(await su`select 1 from users where id = ${gone}`).toHaveLength(0);
    expect(await countFor(kept)).toBe(before);
    expect(await su`select 1 from users where id = ${kept}`).toHaveLength(1);
  });

  test("refuses an admin, an unknown account and the wrong database, changing nothing", async () => {
    const admin = await newUser("delete-admin@example.test", "admin");
    await seed(admin, "admin");
    const rows = await countFor(admin);
    await expect(run(buildAccountDeletionSql({ user: admin, expectDb: database.name }))).rejects.toThrow(/admin/);
    await expect(run(buildAccountDeletionSql({ user: requireTenantId(crypto.randomUUID()), expectDb: database.name }))).rejects.toThrow(/no such account/);
    const reader = await newUser("delete-wrongdb@example.test");
    await seed(reader, "wrongdb");
    await expect(run(buildAccountDeletionSql({ user: reader, expectDb: "pidra" }))).rejects.toThrow(/wrong database/);
    expect(await countFor(admin)).toBe(rows);
    expect(await su`select 1 from users where id = ${reader}`).toHaveLength(1);
  });

  test("the owner account of the test cluster is an admin and is refused too", async () => {
    await expect(run(buildAccountDeletionSql({ user: requireTenantId(BRIDGE_OWNER_ID), expectDb: database.name }))).rejects.toThrow();
  });

  test("a rejected script rolls back: a failing postcheck leaves the account in place", async () => {
    const reader = await newUser("delete-rollback@example.test");
    await seed(reader, "rollback");
    const rows = await countFor(reader);
    // Same script with the final proof forced to fail: the whole transaction must undo the deletes.
    const sabotaged = buildAccountDeletionSql({ user: reader, expectDb: database.name })
      .replace("RAISE NOTICE 'account deleted", "RAISE EXCEPTION 'forced failure'; RAISE NOTICE 'account deleted");
    await expect(run(sabotaged)).rejects.toThrow(/forced failure/);
    expect(await countFor(reader)).toBe(rows);
    expect(await su`select 1 from users where id = ${reader}`).toHaveLength(1);
  });
});
