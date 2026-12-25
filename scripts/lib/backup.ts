// Pure parts of `scripts/backup.ts`: the backup file names and which old ones to delete. Kept apart so the
// retention rule is tested without a database or ssh.

/** What this script writes: database dumps and encrypted copies of the server's settings. Each kind is kept and pruned on its own. */
const KINDS = [/^pidra-prod-\d{8}-\d{6}\.dump$/, /^pidra-env-\d{8}-\d{6}\.age$/];

const stamp = (now: Date) => now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

/** `pidra-prod-YYYYMMDD-HHMMSS.dump` in UTC, so names sort in time order. */
export function backupFileName(now: Date): string {
  return `pidra-prod-${stamp(now)}.dump`;
}

/** `pidra-env-YYYYMMDD-HHMMSS.age` in UTC: the server's `.env`, encrypted with age. */
export function settingsFileName(now: Date): string {
  return `pidra-env-${stamp(now)}.age`;
}

/**
 * The files to delete so that the newest `keep` scheduled backups of each kind remain. Only names this script
 * writes are considered: a hand-named backup (a pre-migration dump) is never listed, whatever its age.
 */
export function expiredBackups(names: readonly string[], keep: number): string[] {
  if (!Number.isInteger(keep) || keep < 1) throw new Error("--keep must be a whole number of at least 1");
  return KINDS.flatMap((kind) => {
    const ours = names.filter((n) => kind.test(n)).sort();
    return ours.slice(0, Math.max(0, ours.length - keep));
  });
}

/**
 * Why a text read from the server is not a usable `.env`, or null when it is one. Guards against saving an
 * empty or cut-off read as a backup: CONFIG_ENCRYPTION_KEY is the one value nothing else can replace.
 */
export function settingsProblem(text: string): string | null {
  return /^CONFIG_ENCRYPTION_KEY=["']?[0-9a-fA-F]{64}["']?\s*$/m.test(text) ? null : "it holds no valid CONFIG_ENCRYPTION_KEY";
}
