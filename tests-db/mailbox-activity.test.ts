// What /settings/email-accounts says a mailbox brings in and whether it can be read, against real SQL: which mails count, over
// which time, and that another account's mail with the same login never does.
import { beforeEach, describe, expect, test } from "bun:test";
import { requireTenantId, type TenantId } from "../src/db/tenant-id";
import { setPrivateEnv } from "./fixtures/dashboard";
import { addAccount, BRIDGE_OWNER_ID, superuserSql, useTestDatabase } from "./fixtures/database";

const database = await useTestDatabase();
setPrivateEnv();
const su = superuserSql(database);
const owner = requireTenantId(BRIDGE_OWNER_ID);
const other = requireTenantId(crypto.randomUUID());
await addAccount(database, other, "other@example.test");
const { loadMailboxActivity, loadTopSenders } = await import("../dashboard/src/lib/server/mailboxActivity");

const DAY = 86_400_000;
const LOGIN = "me@example.test";
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const mailbox = (over: Partial<Parameters<typeof loadMailboxActivity>[1][number]> = {}) =>
  ({ id: "box", user: LOGIN, disabledAt: null, oauthError: null, createdAt: ago(200), updatedAt: ago(200), ...over });
const activity = async (over: Parameters<typeof mailbox>[0] = {}, user: TenantId = owner) => (await loadMailboxActivity(user, [mailbox(over)])).box!;

beforeEach(async () => {
  await su.unsafe("truncate raw_items, extractions, ingest_drops, pipeline_runs, pipeline_run_steps cascade");
});

interface Mail { user?: string; login?: string; id?: string; received?: string; read?: string; sender?: string; used?: boolean }
async function mail({ user = owner, login = LOGIN, id = crypto.randomUUID(), received = ago(1), read = received, sender = "a@example.test", used }: Mail = {}) {
  const [row] = await su`insert into raw_items (user_id, run_date, source_type, source_name, account_id, message_id, received_at, created_at)
    values (${user}, ${read.slice(0, 10)}, 'personal_email', ${sender}, ${login}, ${id}, ${received}, ${read}) returning id`;
  // Two extractions of one mail (a newsletter's stories) must not count it twice.
  for (const cited of used === undefined ? [] : [used, false]) {
    await su`insert into extractions (user_id, raw_item_id, run_date, included_in_report) values (${user}, ${row!.id}, ${read.slice(0, 10)}, ${cited})`;
  }
}
const drop = (id: string, received: string, read = received, sender = "Noise <noise@example.test>") =>
  su`insert into ingest_drops (user_id, run_date, account_id, message_id, sender, received_at, created_at, reason)
    values (${owner}, ${read.slice(0, 10)}, ${LOGIN}, ${id}, ${sender}, ${received}, ${read}, 'ignored_sender')`;
async function read(status: string, at: string, errors: string[] = [], login = LOGIN) {
  const steps = errors.map((error) => ({ step: "phase1", attempt: 1, error, ts: at }));
  const [run] = await su`insert into pipeline_runs (user_id, run_date, status, step_errors) values (${owner}, ${at.slice(0, 10)}, 'completed', ${steps}::jsonb) returning id`;
  await su`insert into pipeline_run_steps (user_id, id, run_id, step, status, started_at) values (${owner}, gen_random_uuid(), ${run!.id}, ${"ingest:imap:" + login}, ${status}, ${at})`;
}

describe("mail volume", () => {
  test("each period counts its own mail, and the average is per week", async () => {
    for (const days of [1, 2, 8, 27]) await mail({ received: ago(days), used: days === 1 });
    for (const days of [40, 80]) await mail({ received: ago(days), used: false });
    await mail({ received: ago(100) });

    const { periods, total, weeks, lastMailAt } = await activity();
    expect(periods["4w"]).toEqual({ received: 4, used: 1, dropped: 0, perWeek: 1 });
    expect(periods["12w"]).toEqual({ received: 6, used: 1, dropped: 0, perWeek: 0.5 });
    expect(periods["1y"].perWeek).toBeCloseTo(7 / (200 / 7), 3);
    expect(total).toBe(7);
    expect(weeks).toEqual([1, 0, 0, 0, 0, 0, 1, 0, 1, 0, 1, 2]);
    expect(Date.now() - Date.parse(lastMailAt!)).toBeLessThan(1.01 * DAY);
  });

  test("a discarded mail counts once however many runs logged it, and not on top of its stored copy", async () => {
    for (const day of [3, 2, 1]) await drop("d1", ago(3), ago(day));
    await drop("both", ago(2));
    await mail({ id: "both", received: ago(2), used: true });
    expect((await activity()).periods["4w"]).toEqual({ received: 2, used: 1, dropped: 1, perWeek: 0.5 });
  });

  test("a mailbox is averaged over the time it was connected, and not at all in its first week", async () => {
    for (const days of [1, 5, 9]) await mail({ received: ago(days), read: ago(days) });
    // Just inside two weeks: exactly 14 days sits on a week boundary, where a millisecond decides.
    const young = await activity({ createdAt: ago(13.999) });
    expect(young.periods["1y"].perWeek).toBeCloseTo(1.5, 3);
    expect(young.weeks).toEqual([...Array(10).fill(null), 1, 2]);

    await su.unsafe("truncate raw_items cascade");
    await mail({ received: ago(1) });
    expect((await activity({ createdAt: ago(3) })).periods["4w"]).toMatchObject({ received: 1, perWeek: null });
  });

  test("a sender's wrong clock cannot place a mail in the future or push the mailbox's start back", async () => {
    await mail({ received: ago(-400), read: ago(1) });
    await mail({ received: "1998-01-01T00:00:00Z", read: ago(1) });
    const { periods, since, lastMailAt, total } = await activity({ createdAt: ago(20) });
    expect([periods["4w"].received, total]).toEqual([1, 2]);
    expect(Date.parse(lastMailAt!)).toBeLessThan(Date.now());
    expect(Math.round((Date.now() - Date.parse(since!)) / DAY)).toBe(20);
  });

  test("only this account's mail to this login counts, and a silent mailbox still has an entry", async () => {
    await mail({ user: other });
    await mail({ login: "else@example.test" });
    expect(await activity()).toMatchObject({ total: 0, lastMailAt: null, status: "unread", periods: { "4w": { received: 0, perWeek: 0 } } });
    expect((await activity({}, other)).total).toBe(1);
    expect(await loadMailboxActivity(owner, [])).toEqual({});
  });
});

describe("health", () => {
  test("the newest finished read decides, with why it failed and when it last worked", async () => {
    await read("ok", ago(3));
    await read("failed", ago(1), [`imap:else@example.test: authentication failed`, `imap:${LOGIN}: Timed out while connecting to server`]);
    await read("running", ago(0.5));
    const failing = await activity();
    expect(failing).toMatchObject({ status: "failed", failure: { kind: "timeout", detail: "Timed out while connecting to server" } });
    expect(Math.round((Date.now() - Date.parse(failing.lastOkAt!)) / DAY)).toBe(3);
    expect(Math.round((Date.now() - Date.parse(failing.lastAttemptAt!)) / DAY)).toBe(1);

    await read("ok", ago(0.1));
    expect(await activity()).toMatchObject({ status: "working", failure: null });
  });

  test("a change made after the failure makes it stale, a dead grant outranks both", async () => {
    await read("failed", ago(1), [`imap:${LOGIN}: authentication failed`]);
    expect((await activity({ updatedAt: ago(0.5) })).status).toBe("changed");
    expect((await activity({ updatedAt: ago(0.5), oauthError: "invalid_grant" })).status).toBe("reconnect");
    expect((await activity({ disabledAt: ago(0.2), oauthError: "invalid_grant" })).status).toBe("off");
  });
});

test("the busiest senders come first, with ignored ones by address and marked as never stored", async () => {
  for (let i = 0; i < 3; i++) await mail({ sender: "busy@example.test", used: i === 0 });
  await mail({ sender: "rare@example.test" });
  await mail({ sender: "old@example.test", received: ago(90) });
  await mail({ sender: "theirs@example.test", user: other });
  await drop("n1", ago(1));
  await drop("n2", ago(2));
  expect(await loadTopSenders(owner, LOGIN)).toEqual([
    { name: "busy@example.test", received: 3, used: 1, stored: true },
    { name: "noise@example.test", received: 2, used: 0, stored: false },
    { name: "rare@example.test", received: 1, used: 0, stored: true },
  ]);
  expect(await loadTopSenders(owner, LOGIN, 1)).toHaveLength(1);
});
