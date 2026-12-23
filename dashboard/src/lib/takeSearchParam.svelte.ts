// One-shot URL parameters (`?oauth=<code>`, `?play=1`): act on the value once, then drop it from the address bar.
import { untrack } from "svelte";
import { page } from "$app/state";
import { replaceState } from "$app/navigation";

/**
 * Runs `handle` once per navigation that carries `name`, then removes the parameter so a reload or back-navigation does not
 * repeat it. Call during component init. Depends on `page.url` alone: `replaceState` changes `page.state` but leaves `page.url`
 * as it was, so an effect that also tracked `page.state` would re-run forever and freeze the tab. `handle` is untracked too.
 */
export function takeSearchParam(name: string, handle: (value: string) => void): void {
  $effect(() => {
    const url = new URL(page.url.href);
    const value = url.searchParams.get(name);
    if (value === null) return;
    untrack(() => {
      handle(value);
      url.searchParams.delete(name);
      replaceState(url, page.state);
    });
  });
}
