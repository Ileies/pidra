// The backup script's naming and retention: scheduled dumps sort by time, only the newest N survive, and a
// dump named by hand (a pre-migration one) is never offered for deletion.
import { describe, expect, test } from "bun:test";
import { backupFileName, expiredBackups, settingsFileName, settingsProblem } from "../scripts/lib/backup";

describe("backup names", () => {
  test("are UTC and sort in time order", () => {
    expect(backupFileName(new Date("2026-12-09T06:05:09Z"))).toBe("pidra-prod-20261209-060509.dump");
    expect(settingsFileName(new Date("2026-12-09T06:05:09Z"))).toBe("pidra-env-20261209-060509.age");
    expect(backupFileName(new Date("2026-12-10T00:00:00Z")) > backupFileName(new Date("2026-12-09T23:59:59Z"))).toBe(true);
  });
});

describe("retention", () => {
  const names = ["pidra-prod-20261201-020000.dump", "pidra-prod-20261203-020000.dump", "pidra-prod-20261202-020000.dump", "pidra-prod-20261204-020000.dump"];

  test("deletes the oldest beyond the newest N, whatever order the directory lists them", () => {
    expect(expiredBackups(names, 2)).toEqual(["pidra-prod-20261201-020000.dump", "pidra-prod-20261202-020000.dump"]);
    expect(expiredBackups(names, 4)).toEqual([]);
    expect(expiredBackups(names, 10)).toEqual([]);
  });

  test("never touches a hand-named or unverified dump", () => {
    const mixed = [...names, "pidra-prod-precutover-20261203-184808.dump", "pidra-prod-20261205-020000.unverified.dump", "notes.txt"];
    expect(expiredBackups(mixed, 1)).toEqual(names.slice().sort().slice(0, 3));
  });

  test("counts dumps and settings copies separately, so neither pushes the other out", () => {
    const settings = ["pidra-env-20261204-020000.age", "pidra-env-20261203-020000.age"];
    expect(expiredBackups([...names, ...settings], 4)).toEqual([]);
    expect(expiredBackups([...names, ...settings], 1)).toEqual([...names.slice().sort().slice(0, 3), "pidra-env-20261203-020000.age"]);
    expect(expiredBackups(["pidra-env-before-rotation.age", ...settings], 2)).toEqual([]);
  });

  test("a keep below one is refused rather than deleting everything", () => {
    expect(() => expiredBackups(names, 0)).toThrow();
    expect(() => expiredBackups(names, 1.5)).toThrow();
    expect(() => expiredBackups(names, Number.NaN)).toThrow();
  });
});

describe("the settings read from the server", () => {
  const key = "ab".repeat(32);

  test("are accepted with a full encryption key, quoted or not", () => {
    expect(settingsProblem(`DATABASE_URL=x\nCONFIG_ENCRYPTION_KEY=${key}\nOTHER=1\n`)).toBeNull();
    expect(settingsProblem(`CONFIG_ENCRYPTION_KEY="${key}"`)).toBeNull();
  });

  test("are refused when empty, cut off or without the key, and the reason quotes nothing", () => {
    for (const text of ["", "DATABASE_URL=x\n", "CONFIG_ENCRYPTION_KEY=\n", `CONFIG_ENCRYPTION_KEY=${key.slice(0, 40)}`, `# CONFIG_ENCRYPTION_KEY=${key}`]) {
      const problem = settingsProblem(text);
      expect(problem, text).not.toBeNull();
      expect(problem).not.toContain("abab");
    }
  });
});
