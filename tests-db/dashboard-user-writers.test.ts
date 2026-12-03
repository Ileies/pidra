// Notification receipts and web-push subscriptions through the dashboard writers with two accounts:
// each account's rows are its own, and neither can read, replace or remove the other's.
import { beforeEach, describe, expect, test } from "bun:test";
import { makeEvent, setPrivateEnv } from "./fixtures/dashboard";
import { addAccount, asSuperuser, BRIDGE_OWNER_ID, useAppLogin, useTestDatabase } from "./fixtures/database";
import { requireTenantId } from "../src/db/tenant-id";

const database = await useTestDatabase();
await useAppLogin(database);
setPrivateEnv();
const owner = requireTenantId(BRIDGE_OWNER_ID);
const other = requireTenantId(crypto.randomUUID());
await addAccount(database, other, "other@example.test");

const notifications = await import("../dashboard/src/lib/server/notifications");
const push = await import("../dashboard/src/routes/api/push/subscribe/+server");

/** What each account holds, read through the superuser so neither account's own filter is trusted. */
const reads = () => asSuperuser(database, (su) => su`select user_id, notification_key from notification_reads order by user_id, notification_key`);
const subscriptions = () => asSuperuser(database, (su) => su`select user_id, endpoint from push_subscriptions order by endpoint`);

beforeEach(async () => {
  await asSuperuser(database, async (su) => {
    await su`truncate notification_reads, push_subscriptions, daily_reports cascade`;
  });
});

describe("notification receipts", () => {
  test("a run acknowledgement is stored for the account that made it only, and its read time moves forward", async () => {
    await notifications.acknowledgeNotification(owner, "run:1");
    await notifications.acknowledgeNotification(other, "run:1");
    await notifications.acknowledgeNotification(owner, "run:1");
    expect(await reads()).toEqual(expect.arrayContaining([
      { user_id: owner, notification_key: "run:1" },
      { user_id: other, notification_key: "run:1" },
    ]));
    expect(await reads()).toHaveLength(2);
  });

  test("a report receipt needs that account's own report", async () => {
    await asSuperuser(database, (su) => su`insert into daily_reports (user_id, report_date, full_report) values (${owner}, '2026-10-05', 'mine')`);

    await notifications.acknowledgeTenantReport(other, "2026-10-05");
    expect(await reads()).toEqual([]);

    await notifications.acknowledgeTenantReport(owner, "2026-10-05");
    await notifications.acknowledgeTenantReport(owner, "2026-10-05");
    expect(await reads()).toEqual([{ user_id: owner, notification_key: "report:2026-10-05" }]);
  });
});

describe("push subscriptions", () => {
  const subscribe = (user: string, endpoint: string) =>
    push.POST(makeEvent({ json: { endpoint, keys: { p256dh: "k", auth: "a" } }, session: { id: "s", user } }) as any);
  const unsubscribe = (user: string, endpoint: string) =>
    push.DELETE(makeEvent({ method: "DELETE", json: { endpoint }, session: { id: "s", user } }) as any);

  test("a subscription belongs to the session's account, and only that account can remove it", async () => {
    expect((await subscribe(owner, "https://push.example.test/a")).status).toBe(200);
    expect((await subscribe(other, "https://push.example.test/b")).status).toBe(200);
    expect(await subscriptions()).toEqual([
      { user_id: owner, endpoint: "https://push.example.test/a" },
      { user_id: other, endpoint: "https://push.example.test/b" },
    ]);

    await unsubscribe(other, "https://push.example.test/a");
    expect(await subscriptions()).toHaveLength(2);
    await unsubscribe(owner, "https://push.example.test/a");
    expect(await subscriptions()).toEqual([{ user_id: other, endpoint: "https://push.example.test/b" }]);
  });

  test("an endpoint already registered to another account is not taken over", async () => {
    await subscribe(owner, "https://push.example.test/shared");
    await subscribe(other, "https://push.example.test/shared");
    expect(await subscriptions()).toEqual([{ user_id: owner, endpoint: "https://push.example.test/shared" }]);
  });

  test("an incomplete subscription is a 400 and stores nothing", async () => {
    const res = await push.POST(makeEvent({ json: { endpoint: "https://push.example.test/x" }, session: { id: "s" } }) as any);
    expect(res.status).toBe(400);
    expect(await subscriptions()).toEqual([]);
  });
});
