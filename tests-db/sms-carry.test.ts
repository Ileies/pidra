// carryUnprocessedSms against real SQL: an SMS stored under the day it arrived is moved onto the next run's
// date unless a run already extracted it, and never across accounts, source types or backwards in time.
import { beforeEach, describe, expect, test } from "bun:test";
import { BRIDGE_OWNER_ID, superuserSql, useTestDatabase } from "./fixtures/database";
import { requireTenantId } from "../src/db/tenant-id";

const database = await useTestDatabase();
const { db, rawItems, extractions } = await import("../src/db");
const { carryUnprocessedSms, storeSms } = await import("../src/ingest/sms");
const owner = requireTenantId(BRIDGE_OWNER_ID);
const other = requireTenantId(crypto.randomUUID());
const su = superuserSql(database);
await su`insert into users (id, email) values (${other}, 'other@example.test')`;

const DAY1 = "2026-12-09";
const DAY2 = "2026-12-10";
const at = (day: string, hour: number) => Date.parse(`${day}T${String(hour).padStart(2, "0")}:00:00Z`);

beforeEach(async () => {
  await database.sql`truncate raw_items, extractions cascade`;
});

const dates = async () => Object.fromEntries((await db.select().from(rawItems)).map((r) => [r.sourceName, r.runDate]));

describe("carryUnprocessedSms", () => {
  test("moves a message that arrived after the previous run onto the next run's date", async () => {
    await storeSms(owner, { from: "+41790000001", body: "hi", timestamp: at(DAY1, 18) });
    expect(await dates()).toEqual({ "+41790000001": DAY1 });
    expect(await carryUnprocessedSms(owner, DAY2)).toBe(1);
    expect(await dates()).toEqual({ "+41790000001": DAY2 });
  });

  test("leaves a message a run already extracted, even a failed extraction, and one dated for the run or later", async () => {
    await storeSms(owner, { from: "+41790000001", body: "done", timestamp: at(DAY1, 1) });
    await storeSms(owner, { from: "+41790000002", body: "failed", timestamp: at(DAY1, 2) });
    await storeSms(owner, { from: "+41790000003", body: "same day", timestamp: at(DAY2, 1) });
    await storeSms(owner, { from: "+41790000004", body: "future", timestamp: at("2026-12-11", 1) });
    const rows = await db.select().from(rawItems);
    for (const [name, aiFailed] of [["+41790000001", false], ["+41790000002", true]] as const) {
      const raw = rows.find((r) => r.sourceName === name)!;
      await db.insert(extractions).values({ userId: owner, rawItemId: raw.id, runDate: DAY1, aiFailed });
    }
    expect(await carryUnprocessedSms(owner, DAY2)).toBe(0);
    expect(await dates()).toEqual({ "+41790000001": DAY1, "+41790000002": DAY1, "+41790000003": DAY2, "+41790000004": "2026-12-11" });
  });

  test("only touches sms rows of the given account", async () => {
    await storeSms(owner, { from: "+41790000001", body: "mine", timestamp: at(DAY1, 18) });
    await storeSms(other, { from: "+41790000002", body: "theirs", timestamp: at(DAY1, 18) });
    await db.insert(rawItems).values({ userId: owner, runDate: DAY1, sourceType: "personal_email", sourceName: "mail", messageId: "m1", rawContent: "x" });
    expect(await carryUnprocessedSms(owner, DAY2)).toBe(1);
    const rows = await su`select source_name, run_date::text as run_date from raw_items order by source_name`;
    expect(rows.map((r: any) => [r.source_name, r.run_date])).toEqual([["+41790000001", DAY2], ["+41790000002", DAY1], ["mail", DAY1]]);
  });

  test("a second run on the same date moves nothing more", async () => {
    await storeSms(owner, { from: "+41790000001", body: "hi", timestamp: at(DAY1, 18) });
    expect(await carryUnprocessedSms(owner, DAY2)).toBe(1);
    expect(await carryUnprocessedSms(owner, DAY2)).toBe(0);
  });
});
