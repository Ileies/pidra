// What the report page says about a day whose briefing is not there, through a whole morning.
import { expect, test } from "bun:test";
import { briefingDue, nextBriefing } from "$pipeline/config/schedule";
import { fmtTime } from "../src/lib/format.js";
import { briefingWait, type BriefingStatus } from "../src/lib/report/awaiting.js";

const DAY = "2026-12-24"; // 06:30 in Berlin is 05:30 UTC
const at = (time: string) => new Date(`${DAY}T${time}:00Z`);
const none: BriefingStatus = { hasReport: false, run: null };
const run = (status: string, hasReport = false): BriefingStatus => ({ hasReport, run: { status, startedAt: at("05:31").toISOString() } });
const wait = (over: Partial<Parameters<typeof briefingWait>[0]> = {}) =>
  briefingWait({ date: DAY, now: at("05:37"), status: none, offline: false, first: false, ...over });

test("the schedule follows Berlin's clock through both DST offsets", () => {
  expect(briefingDue(DAY).toISOString()).toBe("2026-12-24T05:30:00.000Z");
  expect(briefingDue("2026-07-01").toISOString()).toBe("2026-07-01T04:30:00.000Z");
  expect(nextBriefing(at("05:00")).toISOString()).toBe("2026-12-24T05:30:00.000Z");
  expect(nextBriefing(at("05:30")).toISOString()).toBe("2026-12-25T05:30:00.000Z");
});

test("each moment of the morning has its own state", () => {
  expect(wait({ now: at("04:00") }).kind).toBe("scheduled");
  expect(wait({ status: null }).kind).toBe("checking");
  expect(wait().kind).toBe("due");
  expect(wait({ status: run("running") }).kind).toBe("writing");
  expect(wait({ status: run("completed", true) }).kind).toBe("loading");
  expect(wait({ status: run("failed") }).kind).toBe("failed");
  expect(wait({ now: at("15:00") }).kind).toBe("missed");
});

test("offline it claims nothing about a run that is due, and still knows the schedule before it", () => {
  expect(wait({ offline: true, status: run("running") }).kind).toBe("offline");
  expect(wait({ offline: true, status: null, now: at("04:00") }).kind).toBe("scheduled");
});

test("a new account is told when its first briefing arrives", () => {
  const next = fmtTime(nextBriefing(at("15:00")), false);
  const first = wait({ first: true, now: at("15:00"), joinedAt: at("14:50").toISOString() });
  expect(first.kind).toBe("scheduled");
  expect(first.title).toContain("Your first briefing arrives");
  expect(first.title).toContain(next);
});

test("an account that joined after the job started is not promised a place in it", () => {
  expect(wait({ first: true, joinedAt: at("05:35").toISOString() }).kind).toBe("scheduled");
  expect(wait({ first: true, joinedAt: "2026-12-23T18:00:00.000Z" }).kind).toBe("due");
  expect(wait({ first: true, joinedAt: undefined }).kind).toBe("checking");
});
