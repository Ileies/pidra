import { afterEach, beforeEach, expect, test } from "bun:test";
import { appLock } from "../src/lib/appLock.svelte.js";
import { NetError } from "../src/lib/offline/net.js";

// `browser` is false under test, so `net()` is a plain `fetch` and the module registers no listeners:
// these cover the PIN checks, the offline verifier and the setting, not the visibility handling.
const realFetch = globalThis.fetch;
let calls = 0;

function serve(pin: string | "offline" | "signed-out") {
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    calls += 1;
    if (pin === "offline") throw new NetError("offline", false);
    if (pin === "signed-out") return Response.json({ error: "Too many wrong PINs.", signedOut: true }, { status: 401 });
    const sent = (JSON.parse(String(init?.body)) as { pin: string }).pin;
    return sent === pin ? Response.json({ ok: true }) : Response.json({ error: "Incorrect PIN." }, { status: 401 });
  }) as typeof fetch;
}

beforeEach(() => {
  calls = 0;
  localStorage.clear();
  appLock.enabled = true;
  appLock.locked = true;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("a correct PIN unlocks and a wrong one does not", async () => {
  serve("123456");
  expect(await appLock.unlock("000000")).toEqual({ ok: false, error: "Incorrect PIN.", signedOut: false });
  expect(appLock.locked).toBe(true);
  expect(await appLock.unlock("123456")).toEqual({ ok: true });
  expect(appLock.locked).toBe(false);
});

test("a wrong PIN the server rejected is never retried against the local verifier", async () => {
  serve("123456");
  await appLock.unlock("123456");
  appLock.locked = true;
  serve("654321"); // the PIN was changed elsewhere: the old one must not open the app online
  expect((await appLock.unlock("123456")).ok).toBe(false);
  expect(appLock.locked).toBe(true);
});

test("offline, the PIN last verified on this device unlocks", async () => {
  serve("123456");
  await appLock.unlock("123456");
  appLock.locked = true;
  serve("offline");
  expect((await appLock.unlock("000000")).ok).toBe(false);
  expect(appLock.locked).toBe(true);
  expect(await appLock.unlock("123456")).toEqual({ ok: true });
  expect(appLock.locked).toBe(false);
});

test("offline with no verifier stored stays locked and says why", async () => {
  serve("offline");
  const result = await appLock.unlock("123456");
  expect(result.ok).toBe(false);
  expect(result.ok === false && result.error).toContain("connection");
  expect(appLock.locked).toBe(true);
});

test("the server's sign-out is passed on", async () => {
  serve("signed-out");
  const result = await appLock.unlock("123456");
  expect(result.ok === false && result.signedOut).toBe(true);
});

test("changing the setting takes the PIN, and turning the lock off drops the verifier", async () => {
  serve("123456");
  await appLock.unlock("123456");
  expect((await appLock.setEnabled(false, "000000")).ok).toBe(false);
  expect(appLock.enabled).toBe(true);
  expect((await appLock.setEnabled(false, "123456")).ok).toBe(true);
  expect(appLock.enabled).toBe(false);
  expect(localStorage.getItem("pidra:app-lock")).toBeNull();
  expect(localStorage.getItem("pidra:app-lock-verifier")).toBeNull();
  appLock.locked = true;
  expect((await appLock.setEnabled(true, "123456")).ok).toBe(true);
  expect(localStorage.getItem("pidra:app-lock")).toBe("on");
  expect(localStorage.getItem("pidra:app-lock-verifier")).not.toBeNull();
  expect(appLock.locked).toBe(false); // the PIN was just entered, so turning the lock on does not lock the open session
  expect(calls).toBeGreaterThan(0);
});

test("with the lock off, signing in stores no offline verifier", async () => {
  appLock.enabled = false;
  await appLock.markSignedIn("123456");
  expect(appLock.locked).toBe(false);
  expect(localStorage.getItem("pidra:app-lock-verifier")).toBeNull();
});

test("logout forgets the verifier and locks again", async () => {
  serve("123456");
  await appLock.markSignedIn("123456");
  expect(appLock.locked).toBe(false);
  appLock.forget();
  expect(appLock.locked).toBe(true);
  expect(localStorage.getItem("pidra:app-lock-verifier")).toBeNull();
});

test("five wrong offline PINs delete the verifier and ask for the mirror to be wiped", async () => {
  serve("123456");
  await appLock.unlock("123456");
  appLock.locked = true;
  serve("offline");
  for (let i = 0; i < 4; i += 1) {
    const result = await appLock.unlock("000000");
    expect(result.ok === false && result.wipeOffline).toBeFalsy();
  }
  const last = await appLock.unlock("000000");
  expect(last.ok === false && last.wipeOffline).toBe(true);
  expect(localStorage.getItem("pidra:app-lock-verifier")).toBeNull();
  expect(appLock.locked).toBe(true);
  // The right PIN no longer opens the app offline: it needs the server now.
  expect((await appLock.unlock("123456")).ok).toBe(false);
  expect(appLock.locked).toBe(true);
});

test("a correct offline PIN resets the wrong-PIN count", async () => {
  serve("123456");
  await appLock.unlock("123456");
  appLock.locked = true;
  serve("offline");
  for (let i = 0; i < 4; i += 1) await appLock.unlock("000000");
  expect((await appLock.unlock("123456")).ok).toBe(true);
  appLock.locked = true;
  for (let i = 0; i < 4; i += 1) {
    const result = await appLock.unlock("000000");
    expect(result.ok === false && result.wipeOffline).toBeFalsy();
  }
  expect(localStorage.getItem("pidra:app-lock-verifier")).not.toBeNull();
});
