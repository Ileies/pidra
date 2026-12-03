// Scoped IMAP fixture intake via real PostgreSQL roles, migrations and RFC822 parsing. No network IMAP.
import { afterAll, expect, test } from "bun:test";
import { SQL } from "bun";
import { requireTenantId } from "../src/db/tenant-id";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";
import { createTenantAppRole } from "./fixtures/tenant-app-role";

const database = await createLegacyDatabase(process.env.PIDRA_TEST_DATABASE_URL ?? "");
const { sql } = database;
afterAll(database.close);
const manifest = await readMigrations();
const a = requireTenantId(crypto.randomUUID());
const b = requireTenantId(crypto.randomUUID());
const owner = { id: a, email: "owner@example.invalid" };
const mailboxA = crypto.randomUUID();
const mailboxB = crypto.randomUUID();
const siblingMailbox = crypto.randomUUID();
const rollbackMailbox = crypto.randomUUID();
const login = "same-login@example.test";
const alphaIgnore = "a-ignored@example.invalid";
const betaIgnore = "b-ignored@example.invalid";
const first = "2035-02-05";
const parallel = "2035-02-06";
const outage = "2035-02-08";
const previous = "2035-02-03";
const sharedId = "<shared-message@example.invalid>";
const ignoredId = "<filtered-message@example.invalid>";
const oldId = "<old-message@example.invalid>";

await runMigrations(sql, manifest);
await sql`INSERT INTO users (id,email,email_verified_at,role) VALUES (${a},${owner.email},now(),'admin')`;
await runMigrations(sql, manifest, {
  through: 11, owner, enforce: true, sessionRoles: await makeFixtureSessionRoles(sql),
});
await sql`INSERT INTO users (id,email) VALUES (${b},'other@example.invalid')`;
await sql`INSERT INTO email_accounts(id,user_id,label,host,account_user,password,is_news_account,ignore)
  VALUES (${mailboxA},${a},'synthetic A','imap.example.invalid',${login},'not-a-real-key',false,
          ${JSON.stringify([alphaIgnore.toUpperCase()])}::text::jsonb),
         (${mailboxB},${b},'synthetic B','imap.example.invalid',${login},'not-a-real-key',false,
          ${JSON.stringify([betaIgnore])}::text::jsonb),
         (${siblingMailbox},${a},'same login, separate mailbox','sibling.example.invalid',${login},'not-a-real-key',false,null),
         (${rollbackMailbox},${a},'transaction fixture','rollback.example.invalid',${login},'not-a-real-key',false,
          ${JSON.stringify([alphaIgnore])}::text::jsonb)`;
await sql`INSERT INTO raw_items(user_id,run_date,source_type,account_id,message_id,raw_content)
  VALUES (${a},${previous},'personal_email',${login},${oldId},'A archived original text')`;
const role = await createTenantAppRole(database, {
  newsletter_sender_rules: ["SELECT"], raw_items: ["SELECT", "INSERT"],
  ingest_drops: ["SELECT", "INSERT", "DELETE"], imap_mailbox_checkpoints: ["SELECT", "INSERT", "UPDATE"],
});
await sql.unsafe(`GRANT SELECT (id,user_id,account_user,is_news_account,ignore) ON TABLE public.email_accounts TO ${role.role}`);
const restricted = new SQL(role.url, { max: 1 });
afterAll(async () => { await restricted.close(); });
process.env.DATABASE_URL = role.url;
process.env.PIDRA_TENANT_IMAP_FIXTURE = "1";
process.env.IMAP_LOOKBACK_DAYS = "1";
const { ingestTenantFixtureMail } = await import("../src/ingest/local-tenant-imap");

function raw(id: string, body: string, from = "fictional-sender@example.invalid", subject = "Synthetic briefing input"): Buffer {
  return Buffer.from([
    "From: Fixture Sender <" + from + ">",
    "To: " + login,
    "Subject: " + subject,
    "Message-ID: " + id,
    "Date: Mon, 05 Feb 2035 07:00:00 +0000",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "", body, "",
  ].join("\r\n"));
}

const snapshot = (id: string, items: readonly Buffer[]) => ({ id, readSince: async () => items });
const at = (day: string) => new Date(day + "T08:00:00Z");
const intake = (user: typeof a, day: string, ...mailboxes: Parameters<typeof ingestTenantFixtureMail>[2]["mailboxes"]) =>
  ingestTenantFixtureMail(user, day, { now: at(day), mailboxes });

async function checkpoint(user: typeof a, mailbox: string): Promise<string | null> {
  const [row] = await sql<{ timestamp: string | Date }[]>`SELECT last_succeeded_at AS "timestamp"
    FROM imap_mailbox_checkpoints WHERE user_id=${user} AND mailbox_id=${mailbox}`;
  return row ? new Date(row.timestamp).toISOString() : null;
}

test("matching login and RFC822 IDs on one day do not mix two accounts or reassign older mail", async () => {
  const firstA = raw(sharedId, "A-only fictional content");
  const firstB = raw(sharedId, "B-only fictional content");
  const filteredA = raw(ignoredId, "A hidden message", alphaIgnore, "A filtered v1");
  const filteredB = raw(ignoredId, "B hidden message", betaIgnore, "B filtered");
  const [left, right] = await Promise.all([
    intake(a, first, snapshot(mailboxA, [firstA, firstA, filteredA, raw(oldId, "A resent old content")])),
    intake(b, first, snapshot(mailboxB, [firstB, filteredB])),
  ]);
  expect(left).toMatchObject({ stored: 1, dropped: 1, successful: 1, failures: [] });
  expect(right).toMatchObject({ stored: 1, dropped: 1, successful: 1, failures: [] });

  const firstRows = await sql<{ user_id: string; message_id: string; account_id: string; raw_content: string }[]>`
    SELECT user_id,message_id,account_id,raw_content FROM raw_items WHERE run_date=${first}`;
  expect(firstRows).toHaveLength(2);
  for (const row of firstRows) {
    expect([row.message_id,row.account_id]).toEqual([sharedId,login]);
    const own = row.user_id === a ? "A-only" : "B-only";
    const foreign = row.user_id === a ? "B-only" : "A-only";
    expect(row.raw_content).toContain(own);
    expect(row.raw_content).not.toContain(foreign);
  }

  const rerun = await intake(a, first, snapshot(mailboxA, [
    raw(sharedId, "A same-ID attempted overwrite"),
    raw(ignoredId, "A hidden message", alphaIgnore, "A filtered v2"),
  ]));
  expect(rerun).toMatchObject({ stored: 0, dropped: 1, successful: 1, failures: [] });
  const drops = await sql<{ user_id: string; account_id: string; subject: string; reason: string }[]>`
    SELECT user_id,account_id,subject,reason FROM ingest_drops WHERE run_date=${first}`;
  expect(drops).toHaveLength(2);
  expect(drops.find((row) => row.user_id === a)).toMatchObject({ account_id: mailboxA, subject: "A filtered v2", reason: "ignored_sender" });
  expect(drops.find((row) => row.user_id === b)).toMatchObject({ account_id: mailboxB, subject: "B filtered", reason: "ignored_sender" });
  expect((await sql`SELECT raw_content FROM raw_items WHERE run_date=${first} AND user_id=${a}`)[0].raw_content)
    .toContain("A-only fictional content");
  expect(await sql<{ day: string; raw_content: string }[]>`SELECT run_date::text AS day,raw_content FROM raw_items WHERE user_id=${a} AND message_id=${oldId}`)
    .toEqual([{ day: previous, raw_content: "A archived original text" }]);
});

test("parallel same-owner snapshots only store one identified message and replace filter drops", async () => {
  const bothReading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let entered = 0;
  const mail = raw("<new-message@example.invalid>", "A parallel-only message");
  const drop = raw("<new-ignored@example.invalid>", "Ignored in parallel", alphaIgnore);
  const run = () => intake(a, parallel, {
    id: mailboxA,
    readSince: async () => {
      if (++entered === 2) bothReading.resolve();
      await release.promise;
      return [mail, mail, drop];
    },
  });
  const calls = [run(), run()];
  try {
    const both = await Promise.race([bothReading.promise.then(() => true), Bun.sleep(3000).then(() => false)]);
    expect(both).toBe(true);
    release.resolve();
    const results = await Promise.all(calls);
    expect(results.reduce((sum, result) => sum + result.stored, 0)).toBe(1);
    expect(results.every((result) => result.successful === 1 && result.failures.length === 0)).toBe(true);
    expect(await sql`SELECT message_id FROM raw_items WHERE user_id=${a} AND run_date=${parallel}`).toHaveLength(1);
    expect(await sql`SELECT id FROM ingest_drops WHERE user_id=${a} AND run_date=${parallel}`).toHaveLength(1);
  } finally {
    release.resolve();
    await Promise.allSettled(calls);
  }
});

test("another account progresses while a mailbox is parked; only fixed transport failure metadata escapes", async () => {
  const confirmedA = at(parallel);
  const confirmedB = new Date("2035-02-06T12:00:00.000Z");
  // Successful empty intake still covers its read window; an unrelated completed report does not.
  expect(await intake(a, parallel, snapshot(mailboxA, []))).toMatchObject({ stored: 0, successful: 1, failures: [] });
  expect(await ingestTenantFixtureMail(b, parallel, {
    now: confirmedB, mailboxes: [snapshot(mailboxB, [])],
  })).toMatchObject({ stored: 0, successful: 1, failures: [] });
  expect(await checkpoint(a, mailboxA)).toBe(confirmedA.toISOString());
  expect(await checkpoint(b, mailboxB)).toBe(confirmedB.toISOString());
  await sql`INSERT INTO pipeline_runs (user_id,run_date,started_at,status) VALUES
    (${a},'2035-02-07','2035-02-07T06:00:00Z','completed'),
    (${b},'2035-02-07','2035-02-07T08:00:00Z','completed')`;
  const seenA = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const fakeSecret = "imap-credential=fictional-sensitive-fixture";
  const paused = intake(a, outage, {
    id: mailboxA, readSince: async (since) => {
      seenA.resolve(since.toISOString());
      await release.promise;
      throw new Error(fakeSecret);
    },
  });
  try {
    const sinceA = await Promise.race([seenA.promise, paused.then(() => "transport did not run"),
      Bun.sleep(3000).then(() => "transport did not arrive")]);
    expect(sinceA).toBe(confirmedA.toISOString());
    // The pool has already returned COMMIT to the caller; pg_stat_activity may still report
    // that just-finished operation under a busy test runner. Wait briefly while the mock remains
    // blocked. A transaction actually held over readSince cannot drain until release below.
    let active = -1;
    for (let attempt = 0; attempt < 20; attempt++) {
      const [activity] = await sql`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE usename=${role.role} AND xact_start IS NOT NULL`;
      active = activity.n;
      if (active === 0) break;
      await Bun.sleep(25);
    }
    expect(active).toBe(0);
    let sinceB = "";
    expect(await intake(b, outage, {
      id: mailboxB, readSince: async (since) => {
        sinceB = since.toISOString();
        return [raw("<outage-date@example.invalid>", "Unaffected B fictional content")];
      },
    })).toMatchObject({ stored: 1, successful: 1, failures: [] });
    expect(sinceB).toBe(confirmedB.toISOString());
    expect(await checkpoint(b, mailboxB)).toBe(at(outage).toISOString());
    release.resolve();
    const result = await paused;
    expect(result).toMatchObject({ stored: 0, dropped: 0, successful: 0 });
    expect(result.failures).toEqual([{
      step: "phase1", attempt: 1, error: "imap:" + login + ": IMAP fixture transport socket unavailable",
      ts: at(outage).toISOString(),
    }]);
    expect(JSON.stringify(result)).not.toContain(fakeSecret);
    expect(await checkpoint(a, mailboxA)).toBe(confirmedA.toISOString());
    expect(await sql<{ user_id: string }[]>`SELECT user_id FROM raw_items WHERE run_date=${outage}`).toEqual([{ user_id: b }]);
  } finally {
    release.resolve();
    await Promise.allSettled([paused]);
  }
});

test("the window defaults to one day per exact mailbox, caps old coverage at three days, and never rewinds", async () => {
  const firstDay = "2035-03-01";
  let since = "";
  const probe = {
    id: siblingMailbox, readSince: async (value: Date) => { since = value.toISOString(); return []; },
  };
  expect(await checkpoint(a, siblingMailbox)).toBeNull();
  expect(await intake(a, firstDay, probe)).toMatchObject({ stored: 0, successful: 1, failures: [] });
  expect(since).toBe("2035-02-28T08:00:00.000Z");
  expect(await checkpoint(a, siblingMailbox)).toBe(at(firstDay).toISOString());
  expect((await intake(a, "2035-03-07", probe)).successful).toBe(1);
  expect(since).toBe("2035-03-04T08:00:00.000Z");
  expect((await intake(a, "2035-03-06", probe)).successful).toBe(1);
  expect(since).toBe("2035-03-05T08:00:00.000Z");
  expect(await checkpoint(a, siblingMailbox)).toBe(at("2035-03-07").toISOString());
});

test("a failed SQL checkpoint write rolls back the whole mailbox snapshot", async () => {
  const day = "2035-04-10";
  const baseline = raw("<rollback-drop-original@example.invalid>", "Hidden fixture", alphaIgnore, "Original filter");
  const next = raw("<rollback-item@example.invalid>", "Never commit this row");
  const changed = raw("<rollback-drop-new@example.invalid>", "Hidden fixture", alphaIgnore, "Updated filter");
  expect((await intake(a, day, snapshot(rollbackMailbox, [baseline]))).successful).toBe(1);
  const confirmed = await checkpoint(a, rollbackMailbox);
  expect(confirmed).toBe(at(day).toISOString());
  // This artificial constraint fails at the cursor write, after the mailbox attempted a drop
  // rewrite and raw insert. It proves the cursor is not a separate commit from them.
  await sql`ALTER TABLE imap_mailbox_checkpoints ADD CONSTRAINT checkpoint_write_fixture
    CHECK (last_succeeded_at < '2035-04-10T09:00:00Z'::timestamptz)`;
  try {
    const result = await ingestTenantFixtureMail(a, day, {
      now: new Date("2035-04-10T09:00:00.000Z"),
      mailboxes: [snapshot(rollbackMailbox, [next, changed])],
    });
    expect(result).toMatchObject({ stored: 0, dropped: 0, successful: 0, failures: [
      { error: "imap:" + login + ": IMAP fixture processing failed" },
    ] });
    expect(JSON.stringify(result)).not.toContain("checkpoint_write_fixture");
    expect(await checkpoint(a, rollbackMailbox)).toBe(confirmed);
    expect(await sql`SELECT message_id FROM raw_items WHERE user_id=${a} AND message_id='<rollback-item@example.invalid>'`)
      .toHaveLength(0);
    expect(await sql`SELECT subject FROM ingest_drops WHERE user_id=${a} AND account_id=${rollbackMailbox}`)
      .toEqual([{ subject: "Original filter" }]);
  } finally {
    await sql`ALTER TABLE imap_mailbox_checkpoints DROP CONSTRAINT checkpoint_write_fixture`;
  }
});

test("a foreign mailbox is rejected before invoking its transport and credentials are not accessible", async () => {
  let invoked = false;
  const readSince = async () => { invoked = true; return []; };
  await expect(intake(a, first, { id: mailboxA, readSince }, { id: mailboxB, readSince }))
    .rejects.toThrow("No matching set of owned synthetic mailboxes");
  expect(invoked).toBe(false);
  const [grants] = await restricted`SELECT
    has_column_privilege('public.email_accounts','id','SELECT') AS mailbox_id,
    has_column_privilege('public.email_accounts','password','SELECT') AS password,
    has_column_privilege('public.email_accounts','host','SELECT') AS host,
    has_column_privilege('public.email_accounts','label','SELECT') AS label,
    has_table_privilege('public.pipeline_runs','SELECT') AS runs`;
  expect(grants).toMatchObject({ mailbox_id: true, password: false, host: false, label: false, runs: false });
  await expect((async () => await restricted`SELECT password FROM email_accounts`)()).rejects.toMatchObject({ errno: "42501" });
});

test("the disposable role alone cannot opt into IMAP intake", async () => {
  const original = process.env.PIDRA_TENANT_IMAP_FIXTURE;
  delete process.env.PIDRA_TENANT_IMAP_FIXTURE;
  try {
    let invoked = false;
    await expect(intake(a, first, {
      id: mailboxA, readSince: async () => { invoked = true; return []; },
    })).rejects.toThrow("requires the disposable database and explicit fixture flag");
    expect(invoked).toBe(false);
  } finally {
    if (original === undefined) delete process.env.PIDRA_TENANT_IMAP_FIXTURE;
    else process.env.PIDRA_TENANT_IMAP_FIXTURE = original;
  }
});
