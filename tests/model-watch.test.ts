// Protects the time a silent model may cost a morning (src/ai/model-watch.ts): when a tier counts as silent, that it is not
// asked again then, that one stuck request on a good day proves nothing, and that the wait for its return ends. The clock
// is a counter the tests move; nothing here waits.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { ModelTimeout } from "../src/ai/model-timeout";
import {
  assertAnswering, flexIsSilent, flexLeftUnanswered, ModelSilent, noteAnswer, noteUnanswered, RECOVERY_WAIT_MS, waitForFlex, withModelWatch,
} from "../src/ai/model-watch";

const MIN = 60_000, HOUR = 60 * MIN;
let now = 0;
const spies: { mockRestore(): void }[] = [];
beforeEach(() => {
  now = 1_000_000;
  spies.push(
    spyOn(Date, "now").mockImplementation(() => now),
    spyOn(Bun, "sleep").mockImplementation((async (ms: number) => { now += ms; }) as typeof Bun.sleep),
    spyOn(console, "warn").mockImplementation(() => {}), spyOn(console, "log").mockImplementation(() => {}),
  );
});
afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });

/** A call that waits `minutes` and gets nothing. */
const unanswered = (tier: "flex" | "default", minutes: number) => { const from = now; now += minutes * MIN; noteUnanswered(tier, from); };
const watched = (work: () => void | Promise<void>, limit = 10 * HOUR) => withModelWatch(limit, async () => work());

test("outside a watch nothing is remembered: the bridge keeps asking", () => {
  unanswered("flex", 600);
  expect(flexIsSilent()).toBe(false);
  assertAnswering("flex");
});

test("a call that got no answer in half an hour, with nothing else answered, ends the asking on that tier only", () => watched(() => {
  unanswered("flex", 30);
  expect(flexIsSilent()).toBe(true);
  expect(() => assertAnswering("flex")).toThrow(ModelSilent);
  // It has to pass for a timeout, or a step would start over and a section would not go to the standard tier.
  expect(new ModelSilent("x")).toBeInstanceOf(ModelTimeout);
  assertAnswering("default");
  unanswered("default", 10);
  expect(() => assertAnswering("default")).toThrow("stopped answering");
}));

test("one stuck request proves nothing, neither alone nor next to an answered one, but two in a row do", () => watched(() => {
  unanswered("flex", 15);
  expect(flexIsSilent()).toBe(false);
  noteAnswer("flex");
  const stuck = now;
  now += 20 * MIN;
  noteAnswer("flex");
  now += 20 * MIN;
  noteUnanswered("flex", stuck);
  expect(flexIsSilent()).toBe(false);
  unanswered("flex", 15);
  unanswered("flex", 15);
  expect(flexIsSilent()).toBe(true);
}));

test("quick refusals add up to silence too, and an answer that still arrives ends it", () => watched(() => {
  for (let i = 0; i < 39; i++) unanswered("flex", 0.5);
  expect(flexIsSilent()).toBe(false);
  unanswered("flex", 0.5);
  expect(flexIsSilent()).toBe(true);
  noteAnswer("flex");
  assertAnswering("flex");
}));

test("from the deadline on nothing is asked on any tier, however well it answers", () => watched(() => {
  noteAnswer("flex");
  now += HOUR - 1;
  assertAnswering("flex");
  now += 1;
  for (const tier of ["flex", "default"] as const) expect(() => assertAnswering(tier)).toThrow("no time left");
}, HOUR));

test("the wait for flex is only made when it was silent, and ends with its first answer", () => watched(async () => {
  let asked = 0;
  await waitForFlex(async () => { asked++; });
  expect(asked).toBe(0);

  unanswered("flex", 30);
  unanswered("default", 10);
  const from = now;
  await waitForFlex(async () => {
    assertAnswering("flex");
    if (++asked < 3) { unanswered("flex", 1); throw new Error("no capacity"); }
    noteAnswer("flex");
  });
  expect([asked, (now - from) / MIN]).toEqual([3, 4]);
  // Both tiers may be asked again.
  assertAnswering("flex");
  assertAnswering("default");
}));

test("the wait gives up after half an hour, or at the deadline, and flex stays silent", async () => {
  const failing = async () => { unanswered("flex", 1); throw new Error("no capacity"); };
  await watched(async () => {
    unanswered("flex", 30);
    const from = now;
    await waitForFlex(failing);
    expect(now - from).toBeGreaterThan(RECOVERY_WAIT_MS - 3 * MIN);
    expect(now - from).toBeLessThanOrEqual(RECOVERY_WAIT_MS);
    expect(flexIsSilent()).toBe(true);
  });
  await watched(async () => {
    unanswered("flex", 30);
    const from = now;
    await waitForFlex(failing);
    expect(now - from).toBeLessThanOrEqual(5 * MIN);
  }, 35 * MIN);
});

test("quick refusals too short to count as silence are still waited out, and count as silence when the wait brings nothing", () => watched(async () => {
  unanswered("flex", 0.5);
  expect([flexLeftUnanswered(), flexIsSilent()]).toEqual([true, false]);
  const from = now;
  let asked = 0;
  await waitForFlex(async () => { asked++; unanswered("flex", 0.5); throw new Error("no capacity"); });
  expect(asked).toBeGreaterThan(15);
  expect(now - from).toBeLessThanOrEqual(RECOVERY_WAIT_MS);
  expect(flexIsSilent()).toBe(true);
  // An answer clears both, so that a normal morning never waits.
  noteAnswer("flex");
  expect([flexLeftUnanswered(), flexIsSilent()]).toEqual([false, false]);
}));

test("an error that is an answer ends the wait: only silence is worth waiting for", () => watched(async () => {
  unanswered("flex", 30);
  let asked = 0;
  await waitForFlex(async () => { asked++; throw new Error("HTTP 400"); });
  expect(asked).toBe(1);
  expect(flexIsSilent()).toBe(false);
}));
