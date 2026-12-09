// Pure parts of `scripts/backup.ts`: the backup file names and which old ones to delete. Kept apart so the
// retention rule is tested without a database or ssh.

const NAME = /^pidra-prod-(\d{8}-\d{6})\.dump$/;

/** `pidra-prod-YYYYMMDD-HHMMSS.dump` in UTC, so names sort in time order. */
export function backupFileName(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `pidra-prod-${stamp}.dump`;
}

/**
 * The files to delete so that the newest `keep` scheduled backups remain. Only names this script writes are
 * considered: a hand-named backup (a pre-migration dump) is never listed, whatever its age.
 */
export function expiredBackups(names: readonly string[], keep: number): string[] {
  if (!Number.isInteger(keep) || keep < 1) throw new Error("--keep must be a whole number of at least 1");
  const ours = names.filter((n) => NAME.test(n)).sort();
  return ours.slice(0, Math.max(0, ours.length - keep));
}
