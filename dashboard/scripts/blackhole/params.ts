/**
 * One-shot URL parameters (`src/lib/takeSearchParam.svelte.ts`) must be dropped without freezing the tab: an effect that
 * re-triggers itself through `replaceState` blocks the main thread for good. Drives `/<date>?play=1`, which needs no database;
 * `/settings/email-accounts?oauth=<code>` goes through the same helper.
 */
import type { chromium } from "playwright-core";
import * as F from "./fixture.ts";
import { DESIGNED_WITHIN_MS, results, visible } from "./helpers.ts";
import { LaneProxy } from "./proxy.ts";

type Browser = Awaited<ReturnType<typeof chromium.launch>>;

/** Pushes one result onto the shared `results`. A frozen tab answers nothing, so every wait here is bounded from outside the page. */
export async function runParams(browser: Browser, upstream: string): Promise<void> {
  const started = performance.now();
  const proxy = new LaneProxy(upstream);
  const context = await browser.newContext({ serviceWorkers: "block" });
  let error: string | undefined;
  try {
    await context.addCookies([{ name: "pidra_ui", value: "1", url: proxy.origin }]);
    const page = await context.newPage();
    // The mirror fills first: until then a day page only shows the first download.
    await page.goto(`${proxy.origin}/`);
    await visible(page.getByText(F.TEXT.personal), performance.now() + 30_000);
    await page.goto(`${proxy.origin}/${F.EMPTY_DAY}?play=1`, { waitUntil: "commit" });
    const dropped = page.waitForFunction(() => location.search === "", undefined, { timeout: DESIGNED_WITHIN_MS }).then(() => page.evaluate(() => true));
    const ok = await Promise.race([dropped.catch(() => false), Bun.sleep(DESIGNED_WITHIN_MS + 1_000).then(() => false)]);
    if (!ok) throw new Error("the parameter was not dropped, or the tab froze doing it");
  } catch (err) {
    error = err instanceof Error ? err.message.split("\n")[0] : String(err);
  }
  results.push({ lane: "params", name: "/<date>?play=1 drops its parameter", ms: Math.round(performance.now() - started), error });
  await Promise.race([context.close().catch(() => {}), Bun.sleep(1_000)]);
  proxy.stop();
}
