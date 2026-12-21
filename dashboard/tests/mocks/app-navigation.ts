/**
 * Stub for `$app/navigation`. `invalidate` records the dependency keys a predicate matched, so a
 * test can assert exactly which mirror stores a write or a sync re-ran loads for.
 */

import { MIRROR_STORES } from "../../src/lib/offline/db.js";

export const invalidated: string[][] = [];

export async function invalidate(match: (url: URL) => boolean): Promise<void> {
  const keys = [...MIRROR_STORES, "status"].map((name) => `mirror:${name}`);
  invalidated.push(keys.filter((key) => match(new URL(key))).sort());
}

/** `replaceState` calls a page made (the one-shot `?oauth=` param is dropped this way), URL strings in order. */
export const replaced: string[] = [];

export function replaceState(url: string | URL): void {
  replaced.push(String(url));
}
