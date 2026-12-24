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

export async function refreshAll(): Promise<void> {}

/**
 * `goto` calls in order. SvelteKit 3's real `goto` throws for a URL that is no page route; a test
 * lists those URLs in `unroutable` to get the same behaviour.
 */
export const visited: string[] = [];
export const unroutable = new Set<string>();

export async function goto(url: string | URL): Promise<void> {
  if (unroutable.has(String(url))) throw new Error("https://svelte.dev/e/kit/navigation_route_missing");
  visited.push(String(url));
}

/** `replaceState` calls a page made (the one-shot `?oauth=` param is dropped this way), URL strings in order. */
export const replaced: string[] = [];

export function replaceState(url: string | URL): void {
  replaced.push(String(url));
}
