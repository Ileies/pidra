import { expect, test } from "bun:test";
import { groupSources } from "../src/lib/questionSources.ts";

const mail = (from: string, subject: string | null, run_date: string) => ({ from, subject, run_date });

test("identical sender and subject collapse into one line with a count", () => {
  const groups = groupSources(
    [
      mail("noreply@example.com", "Complete your account", "2026-12-23"),
      mail("noreply@example.com", "Complete your account", "2026-12-23"),
      mail("noreply@example.com", "Something else", "2026-12-23"),
    ],
    "2026-12-23",
  );
  expect(groups.map(({ subject, count }) => [subject, count])).toEqual([
    ["Complete your account", 2],
    ["Something else", 1],
  ]);
});

test("a date shows only when it differs from the day the question was asked", () => {
  expect(groupSources([mail("10086", null, "2026-12-16")], "2026-12-16")[0].when).toBeNull();
  expect(groupSources([mail("10086", null, "2026-12-14")], "2026-12-16")[0].when).toContain("14");
  const range = groupSources([mail("10086", null, "2026-12-16"), mail("10086", null, "2026-12-14")], "2026-12-16")[0].when;
  expect(range).toMatch(/14.* - .*16/);
});
