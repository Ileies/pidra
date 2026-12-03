// Real browser proof for the staged profile store. Serves only a synthetic bundle on loopback.
import { chromium } from "playwright-core";
import { chromePath } from "./server.ts";
import type { ActiveProfile, OfflineProfileStore } from "../../src/lib/offline/profile-db.js";
import type { TenantId } from "$pipeline/db/tenant-id";

type BrowserWindow = Window & { fixture: OfflineProfileStore };
const built = await Bun.build({
  entrypoints: [new URL("../../src/lib/offline/profile-db.ts", import.meta.url).pathname],
  target: "browser", format: "esm",
});
if (!built.success || built.outputs.length !== 1) throw new Error("Offline profile fixture did not bundle");
const module = built.outputs[0];
const script = '<script type="module">import { OfflineProfileStore } from "/module.js"; window.fixture = new OfflineProfileStore();</script>';
const local = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    return new URL(request.url).pathname === "/module.js"
      ? new Response(module, { headers: { "content-type": "application/javascript" } })
      : new Response(script, { headers: { "content-type": "text/html" } });
  },
});
const browser = await chromium.launch({ executablePath: chromePath(), headless: true });
const fail = (condition: boolean, problem: string) => { if (!condition) throw new Error(problem); };
const first = "dc4518a2-8030-4623-9bc5-ec2e531e0bac" as TenantId;
const second = "dc4518a2-8030-4623-9bc5-ec2e531e0bad" as TenantId;
const now = Date.now();
try {
  const tabs = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
  const a = await tabs.newPage();
  const b = await tabs.newPage();
  await Promise.all([a.goto(local.url.href), b.goto(local.url.href)]);
  for (const page of [a, b]) await page.waitForFunction(() => !!(window as unknown as BrowserWindow).fixture);
  const aProfile = await a.evaluate(async ({ user, time }) => {
    const store = (window as unknown as BrowserWindow).fixture;
    const profile = await store.bind(await store.captureBinding(), { user, expiresAt: time + 60_000 }, time);
    if (!profile) throw new Error("First profile did not bind");
    await store.replaceRows(profile, user, { reports: [{ id: "same-day" }] }, time);
    await store.queue(profile, { id: "saved-note", seq: 1 }, time);
    return profile;
  }, { user: first, time: now });
  await tabs.setOffline(true);
  fail(await b.evaluate(async ({ profile, time }) => {
    const store = (window as unknown as BrowserWindow).fixture;
    return (await store.resume(time))?.user === profile.user && (await store.readRows(profile, "reports", time)).length === 1;
  }, { profile: aProfile, time: now }), "Verified profile could not resume from local IndexedDB alone");

  await tabs.setOffline(false);
  const bProfile = await b.evaluate(async ({ user, time }) => {
    const store = (window as unknown as BrowserWindow).fixture;
    const profile = await store.bind(await store.captureBinding(), { user, expiresAt: time + 60_000 }, time);
    if (!profile) throw new Error("Second profile did not bind");
    if ((await store.pending(profile, time)).length || (await store.readRows(profile, "reports", time)).length) {
      throw new Error("Second profile saw another profile's data");
    }
    await store.replaceRows(profile, user, { reports: [{ id: "same-day" }] }, time);
    return profile;
  }, { user: second, time: now });
  fail(await a.evaluate(async ({ profile, time }) => {
    const store = (window as unknown as BrowserWindow).fixture;
    return !(await store.replaceRows(profile, profile.user, { reports: [{ id: "late" }] }, time))
      && !(await store.unbind(profile)) && (await store.readRows(profile, "reports", time)).length === 0;
  }, { profile: aProfile, time: now }), "A stale tab could alter persisted briefing state");

  const logout = (profile: ActiveProfile) => (window as unknown as BrowserWindow).fixture.unbind(profile);
  fail(await b.evaluate(logout, bProfile), "Logout could not clear the active mirror");
  fail(await a.evaluate(async ({ user, time }) => {
    const store = (window as unknown as BrowserWindow).fixture;
    if (await store.resume(time)) return false;
    const profile = await store.bind(await store.captureBinding(), { user, expiresAt: time + 60_000 }, time);
    if (!profile) return false;
    return (await store.pending(profile, time)).some((row) => row.id === "saved-note")
      && (await store.readRows(profile, "reports", time)).length === 0;
  }, { user: first, time: now }), "Returning owner could not recover just their pending work");
  console.log("account-profiles: two Chromium tabs verified offline reading, isolation, logout and draft recovery");
} finally {
  await browser.close();
  local.stop();
}
