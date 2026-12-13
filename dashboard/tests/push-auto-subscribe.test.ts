// `push.autoSubscribe()` runs on every start of a signed-in session: it resubscribes silently when
// the permission is already granted, asks once per device while it is undecided, and never nags a denial.
import { afterEach, beforeEach, expect, mock, test } from "bun:test";

const events: string[] = [];
mock.module("$app/env/public", () => ({ PUBLIC_VAPID_KEY: "" }));
const { push } = await import("../src/lib/push.svelte.js");
const { toasts } = await import("../src/lib/toast.svelte.js");

let permission: NotificationPermission;
let answer: NotificationPermission;

// `net()` goes straight to `fetch` here (`browser` is false in tests, see tests/setup.ts), so the
// real module stays in place and only the transport is stubbed.
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const item of [...toasts.items]) toasts.dismiss(item.id);
});

beforeEach(() => {
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    events.push(`${init.method} ${url}`);
    return new Response("{}");
  }) as unknown as typeof fetch;
  events.length = 0;
  localStorage.clear();
  permission = "default";
  answer = "granted";
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      ready: Promise.resolve({
        pushManager: {
          getSubscription: async () => null,
          subscribe: async () => (events.push("subscribe"), { toJSON: () => ({ endpoint: "https://push.example.test/abc" }) }),
        },
      }),
    },
  });
  (window as unknown as Record<string, unknown>).PushManager = class {};
  (globalThis as unknown as Record<string, unknown>).Notification = {
    get permission() {
      return permission;
    },
    requestPermission: async () => (events.push("ask"), (permission = answer)),
  };
});

test("an undecided permission is asked once, then subscribed", async () => {
  await push.start();
  await push.autoSubscribe();
  expect(events).toEqual(["ask", "subscribe", "POST /api/push/subscribe"]);
  expect(push.state).toBe("subscribed");
});

test("a dismissed prompt is not asked again on the next start", async () => {
  answer = "default";
  await push.start();
  await push.autoSubscribe();
  await push.start();
  await push.autoSubscribe();
  expect(events).toEqual(["ask"]);
  expect(push.state).toBe("unsubscribed");
});

test("a granted permission resubscribes without a prompt, as after a logout", async () => {
  permission = "granted";
  await push.start();
  await push.autoSubscribe();
  expect(events).toEqual(["subscribe", "POST /api/push/subscribe"]);
});

test("a denial is never asked and nothing is subscribed", async () => {
  permission = "denied";
  await push.start();
  await push.autoSubscribe();
  expect(events).toEqual([]);
  expect(push.state).toBe("denied");
});
