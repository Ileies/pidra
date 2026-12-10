// `push.release()` runs before a sign-out: the browser's push subscription is dropped on the server
// and in the browser, in that order, and a failure of either never stops the sign-out.
import { beforeEach, expect, mock, test } from "bun:test";

const events: string[] = [];
let serverFails = false;
mock.module("$app/env/public", () => ({ PUBLIC_VAPID_KEY: "" }));
mock.module("#lib/offline/net.js", () => ({
  net: async (url: string, init: RequestInit) => {
    events.push(`${init.method} ${url} ${init.body}`);
    if (serverFails) throw new Error("offline");
    return new Response("{}");
  },
}));
const { push } = await import("../src/lib/push.svelte.js");

let subscription: { endpoint: string; unsubscribe: () => Promise<boolean> } | null;
let lookupFails: boolean;

beforeEach(() => {
  events.length = 0;
  serverFails = false;
  lookupFails = false;
  subscription = { endpoint: "https://push.example.test/abc", unsubscribe: async () => (events.push("unsubscribe"), true) };
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { ready: Promise.resolve({ pushManager: { getSubscription: async () => { if (lookupFails) throw new Error("no worker"); return subscription; } } }) },
  });
  (window as unknown as Record<string, unknown>).PushManager = class {};
  push.state = "subscribed";
});

test("the server row is deleted first, then the browser subscription, and the state follows", async () => {
  await push.release();
  expect(events).toEqual(['DELETE /api/push/subscribe {"endpoint":"https://push.example.test/abc"}', "unsubscribe"]);
  expect(push.state).toBe("unsubscribed");
});

test("a failed server call still unsubscribes the browser, so the endpoint dies anyway", async () => {
  serverFails = true;
  await push.release();
  expect(events.at(-1)).toBe("unsubscribe");
  expect(push.state).toBe("unsubscribed");
});

test("with no subscription nothing is sent, and a worker that cannot answer never throws", async () => {
  subscription = null;
  await push.release();
  expect(events).toEqual([]);
  lookupFails = true;
  await push.release();
  expect(events).toEqual([]);
});
