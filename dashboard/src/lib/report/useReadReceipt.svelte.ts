import { flush, markReportRead } from "#lib/offline/outbox.js";
import { navBadges } from "#lib/navBadges.svelte.js";

/**
 * A report is acknowledged only once the reader reaches its actual end (page bottom). Call during
 * component init. The receipt goes through the offline outbox (`report.read`): it marks the mirror
 * at once, works offline, and reaches the server and every other device on the next flush and sync.
 * Pass `enabled: false` once the mirror already says read. The opted-in account fixture supplies
 * its scoped online transport instead. A receipt is never written to the legacy queue in that mode.
 */
export function useReadReceipt(
  args: () => { date: string; enabled: boolean },
  markNow?: (date: string, signal: AbortSignal) => Promise<void>,
) {
  $effect(() => {
    const { date, enabled } = args();
    if (!enabled) return;
    let marked = false;
    const request = new AbortController();
    const checkBottom = async () => {
      if (marked) return;
      if (window.scrollY + window.innerHeight < document.documentElement.scrollHeight - 2) return;
      marked = true;
      try {
        if (markNow) await markNow(date, request.signal);
        else {
          await markReportRead(date);
          void flush().then(() => navBadges.refresh());
        }
      } catch {
        marked = false;
      }
    };
    window.addEventListener("scroll", checkBottom, { passive: true });
    window.addEventListener("resize", checkBottom);
    if (markNow) window.addEventListener("online", checkBottom);
    void checkBottom();
    return () => {
      request.abort();
      window.removeEventListener("scroll", checkBottom);
      window.removeEventListener("resize", checkBottom);
      if (markNow) window.removeEventListener("online", checkBottom);
    };
  });
}
