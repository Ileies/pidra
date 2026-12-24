// Calendar intake in a migrated disposable PG cluster, with no SDK client or OAuth capability.
import { afterAll, expect, test } from "bun:test";
import { SQL } from "bun";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { requireTenantId, type TenantId } from "../src/db/tenant-id";
import type { CalendarProviderEvent, PrimaryCalendarWindow } from "../src/ingest/calendar-events";
import { createTenantAppRole } from "./fixtures/tenant-app-role";

const database = await createLegacyDatabase(process.env.PIDRA_TEST_DATABASE_URL ?? "");
const { sql } = database;
afterAll(database.close);
const manifest = await readMigrations();
const a = requireTenantId(crypto.randomUUID());
const b = requireTenantId(crypto.randomUUID());
const owner = { id: a, email: "owner@example.invalid" };
await runMigrations(sql, manifest);
await sql`INSERT INTO users(id,email,email_verified_at,role) VALUES (${a},${owner.email},now(),'admin')`;
await runMigrations(sql, manifest, { through: 4, owner, enforce: true });
await sql`INSERT INTO users(id,email) VALUES (${b},'other@example.invalid')`;
const role = await createTenantAppRole(database, { raw_items: ["SELECT", "INSERT"] });
await sql.unsafe(`GRANT UPDATE (run_date,raw_content,received_at) ON TABLE public.raw_items TO ${role.role}`);
process.env.DATABASE_URL = role.url;
process.env.PIDRA_TENANT_CALENDAR_FIXTURE = "1";
const { ingestTenantFixtureCalendar, loadTenantFixtureCalendarRows } = await import("../src/ingest/local-tenant-calendar");

const first = "2036-02-05";
const repeated = "2036-03-05";
const originalDay = "2036-04-05";
const nextDay = "2036-04-06";
const outage = "2036-05-05";
const at = (day: string) => new Date(day + "T06:30:00.000Z");
const timed = (id: string, title: string, date: string): CalendarProviderEvent => ({
  id, summary: title,
  start: { dateTime: date + "T09:00:00+01:00" },
  end: { dateTime: date + "T09:30:00+01:00" },
});
const list = (...events: CalendarProviderEvent[]) => async () => events;
const ingest = (
  user: TenantId, day: string,
  listEvents: (query: PrimaryCalendarWindow) => Promise<readonly CalendarProviderEvent[]>,
) => ingestTenantFixtureCalendar(user, day, { now: at(day), listEvents });

test("same provider ID across readers has distinct raw rows, scoped bodies, and the primary seven-day query", async () => {
  const same = "fixture-calendar-id";
  const queries: PrimaryCalendarWindow[] = [];
  const [left, right] = await Promise.all([
    ingest(a, first, async (query) => {
      queries.push(query);
      return [timed(same, "A-only fictional appointment", first)];
    }),
    ingest(b, first, async (query) => {
      queries.push(query);
      return [{ id: same, summary: "B-only fictional vacation", start: { date: first }, end: { date: "2036-02-06" } }];
    }),
  ]);
  expect(queries).toEqual(Array.from({ length: 2 }, () => ({
    calendarId: "primary", singleEvents: true, orderBy: "startTime", maxResults: 50,
    timeMin: at(first).toISOString(), timeMax: at("2036-02-12").toISOString(),
  })));
  expect(left).toMatchObject({ stored: 1, successful: 1, failures: [] });
  expect(right).toMatchObject({ stored: 1, successful: 1, failures: [] });
  expect(left.rowIds).toHaveLength(1);
  expect(right.rowIds).toHaveLength(1);
  const [leftId] = left.rowIds, [rightId] = right.rowIds;
  expect(leftId).not.toBe(rightId);
  const unrelated = crypto.randomUUID();
  await sql`INSERT INTO raw_items(id,user_id,run_date,source_type,message_id,raw_content)
    VALUES (${unrelated},${a},${first},'todo','todo:fixture','{"id":"wrong-source","title":"Not calendar"}')`;
  expect(await loadTenantFixtureCalendarRows(a, first, [rightId])).toEqual([]);
  expect(await loadTenantFixtureCalendarRows(b, first, [leftId])).toEqual([]);
  expect(await loadTenantFixtureCalendarRows(a, nextDay, [leftId])).toEqual([]);
  expect(await loadTenantFixtureCalendarRows(a, first, [])).toEqual([]);
  const own = await loadTenantFixtureCalendarRows(a, first, [leftId, rightId, unrelated, crypto.randomUUID()]);
  expect(own).toEqual([{
    id: same, title: "A-only fictional appointment", start: first + "T09:00:00+01:00", end: first + "T09:30:00+01:00",
    location: null, description: null, attendees: [], is_all_day: false,
  }]);
  expect(await loadTenantFixtureCalendarRows(b, first, [rightId])).toEqual([{
    id: same, title: "B-only fictional vacation", start: first, end: "2036-02-06",
    location: null, description: null, attendees: [], is_all_day: true,
  }]);
  const stored = await sql<{ id: string; user_id: string; source_type: string; raw_content: string }[]>`
    SELECT id,user_id,source_type,raw_content FROM raw_items WHERE message_id=${"calendar:" + same}`;
  expect(stored).toHaveLength(2);
  expect(stored.find((row) => row.user_id === a)).toMatchObject({ id: leftId, source_type: "calendar" });
  expect(stored.find((row) => row.user_id === a)?.raw_content).not.toContain("B-only");
  expect(stored.find((row) => row.user_id === b)).toMatchObject({ id: rightId, source_type: "calendar" });
  expect(stored.find((row) => row.user_id === b)?.raw_content).not.toContain("A-only");
});

test("same owner parallel and sequential snapshots update a single raw row", async () => {
  const id = "fixture-parallel-id";
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reading = 0;
  const read = (title: string) => ingest(a, repeated, async () => {
    if (++reading === 2) ready.resolve();
    await release.promise;
    return [timed(id, title, repeated)];
  });
  const writes = [read("Parallel write A"), read("Parallel write B")];
  try {
    expect(await Promise.race([ready.promise.then(() => true), Bun.sleep(3000).then(() => false)])).toBe(true);
    release.resolve();
    const [left, right] = await Promise.all(writes);
    expect(left).toMatchObject({ stored: 1, successful: 1, failures: [] });
    expect(right).toMatchObject({ rowIds: left.rowIds, stored: 1, successful: 1, failures: [] });
    expect(left.rowIds).toHaveLength(1);

    const refreshed = await ingest(a, repeated, list(timed(id, "Sequential final snapshot", repeated)));
    expect(refreshed).toMatchObject({ rowIds: left.rowIds, stored: 1, successful: 1, failures: [] });
    expect(await loadTenantFixtureCalendarRows(a, repeated, refreshed.rowIds))
      .toMatchObject([{ id, title: "Sequential final snapshot" }]);
    expect(await sql`SELECT id FROM raw_items WHERE user_id=${a} AND message_id=${"calendar:" + id}`).toHaveLength(1);
  } finally {
    release.resolve();
    await Promise.allSettled(writes);
  }
});

test("next-day refresh keeps row identity, drops stale day access, and does not touch absent or foreign snapshots", async () => {
  const keptId = "fixture-next-day-id";
  const droppedId = "fixture-left-window-id";
  const rawA = await ingest(a, originalDay, list(
    timed(keptId, "A original schedule", originalDay),
    timed(droppedId, "Missing from tomorrow snapshot", originalDay),
  ));
  const rawB = await ingest(b, originalDay, list(timed(keptId, "B unchanged", originalDay)));
  const refreshed = await ingest(a, nextDay, list(timed(keptId, "A refreshed schedule", nextDay)));
  expect(refreshed.rowIds).toHaveLength(1);
  expect(rawA.rowIds).toContain(refreshed.rowIds[0]);
  expect(await loadTenantFixtureCalendarRows(a, originalDay, refreshed.rowIds)).toEqual([]);
  expect(await loadTenantFixtureCalendarRows(a, nextDay, rawA.rowIds))
    .toMatchObject([{ id: keptId, title: "A refreshed schedule" }]);
  expect(await loadTenantFixtureCalendarRows(a, originalDay, rawA.rowIds))
    .toMatchObject([{ id: droppedId, title: "Missing from tomorrow snapshot" }]);
  expect(await loadTenantFixtureCalendarRows(b, nextDay, rawB.rowIds)).toEqual([]);
  expect(await loadTenantFixtureCalendarRows(b, originalDay, rawB.rowIds)).toMatchObject([{ id: keptId, title: "B unchanged" }]);
});

test("a parked transport holds no connection in a DB transaction, and a failing one cannot disclose the provider error", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const secretLike = "synthetic-oauth-error-detail: never-return-this-provider-text";
  const paused = ingest(a, outage, async () => {
    entered.resolve();
    await release.promise;
    throw new Error(secretLike);
  });
  try {
    expect(await Promise.race([entered.promise.then(() => true), paused.then(() => false, () => false), Bun.sleep(3000).then(() => false)]))
      .toBe(true);
    // pg_stat_activity can lag the previous test's commits by a moment under load: poll, don't sample
    // once. A transaction held across the parked transport stays open and still fails here.
    let open = -1;
    for (const deadline = Date.now() + 2000; open !== 0 && Date.now() < deadline; await Bun.sleep(20)) {
      const [activity] = await sql`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE usename=${role.role} AND xact_start IS NOT NULL`;
      open = activity.n;
    }
    expect(open).toBe(0);

    const healthy = await ingest(b, outage, list(timed("fixture-healthy-id", "B independently reached storage", outage)));
    expect(healthy).toMatchObject({ stored: 1, successful: 1, failures: [] });
    expect(await loadTenantFixtureCalendarRows(b, outage, healthy.rowIds))
      .toMatchObject([{ title: "B independently reached storage" }]);
    release.resolve();
    const failure = await paused;
    expect(failure).toEqual({ stored: 0, rowIds: [], successful: 0, failures: [{
      step: "phase1", attempt: 1, error: "calendar: Calendar fixture socket unavailable", ts: at(outage).toISOString(),
    }] });
    expect(JSON.stringify(failure)).not.toContain(secretLike);
    expect(await sql`SELECT id FROM raw_items WHERE user_id=${a} AND run_date=${outage}`).toHaveLength(0);
  } finally {
    release.resolve();
    await Promise.allSettled([paused]);
  }
});

test("a same-owner collision with another source rolls back the complete update and returns no row ID", async () => {
  const day = "2036-06-01";
  const unrelated = "calendar:zz-fixture-collision";
  await sql`INSERT INTO raw_items (user_id,run_date,source_type,message_id,raw_content)
    VALUES (${a},'2036-05-31','todo',${unrelated},'unrelated fixture')`;
  const result = await ingest(a, day, list(
    timed("aa-new-event", "must be rolled back", day),
    timed("zz-fixture-collision", "must not replace another source", day),
  ));
  expect(result).toEqual({ stored: 0, rowIds: [], successful: 0, failures: [{
    step: "phase1", attempt: 1, error: "calendar: Calendar fixture processing failed", ts: at(day).toISOString(),
  }] });
  expect(await sql`SELECT id FROM raw_items WHERE user_id=${a} AND run_date=${day}`).toHaveLength(0);
  expect(await sql<{ source_type: string; raw_content: string }[]>`
    SELECT source_type,raw_content FROM raw_items WHERE user_id=${a} AND message_id=${unrelated}`)
    .toEqual([{ source_type: "todo", raw_content: "unrelated fixture" }]);
});

test("table capability stays narrow, and the fixture flag is mandatory before transport", async () => {
  const restricted = new SQL(role.url, { max: 1 });
  try {
    const [grants] = await restricted`SELECT
      has_column_privilege('public.raw_items','run_date','UPDATE') AS date_write,
      has_column_privilege('public.raw_items','raw_content','UPDATE') AS raw_write,
      has_column_privilege('public.raw_items','received_at','UPDATE') AS received_write,
      has_column_privilege('public.raw_items','user_id','UPDATE') AS owner_write,
      has_column_privilege('public.raw_items','message_id','UPDATE') AS message_write,
      has_table_privilege('public.email_accounts','SELECT') AS mailboxes_read`;
    expect(grants).toMatchObject({
      date_write: true, raw_write: true, received_write: true, owner_write: false, message_write: false, mailboxes_read: false,
    });
    const original = process.env.PIDRA_TENANT_CALENDAR_FIXTURE;
    delete process.env.PIDRA_TENANT_CALENDAR_FIXTURE;
    try {
      let invoked = false;
      await expect(ingest(a, first, async () => { invoked = true; return []; })).rejects.toThrow();
      expect(invoked).toBe(false);
    } finally {
      if (original === undefined) delete process.env.PIDRA_TENANT_CALENDAR_FIXTURE;
      else process.env.PIDRA_TENANT_CALENDAR_FIXTURE = original;
    }
  } finally {
    await restricted.close();
  }
});
