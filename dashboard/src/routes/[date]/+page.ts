import { isDateKey } from "$pipeline/util/ids";
import type { PageLoad } from "./$types";
import { error } from "@sveltejs/kit";
import { fmtDate, utcDay } from "#lib/format.js";
import { localProfileMode } from "#lib/offline/profile-mode.js";
import { profileLocalView, profileRows } from "#lib/offline/profile-runtime.js";
import type { ActiveProfile } from "#lib/offline/profile-db.js";
import type { MirroredReport } from "#lib/mirror/types.js";
import { archive, mirrorEmpty, report, reportDates } from "#lib/offline/repo.js";

/**
 * Client-rendered and local-first. Was `+page.server.ts`
 * querying Postgres directly; offline that meant no HTML and no `__data.json`, so a cached report
 * could be looked at but not rated, searched or re-rendered. Reads the mirror only and never waits
 * for the network: a background sync that changes a report re-runs this load by itself.
 *
 * A day without a report has no page. Today is the one exception: it says how its briefing is doing
 * (`AwaitingBriefing.svelte`).
 */
export const ssr = false;

export const load: PageLoad = async ({ params, depends }) => {
  const { date } = params;
  if (!isDateKey(date)) error(404, "Not found");

  let profile: ActiveProfile | null = null;
  let data: MirroredReport | null;
  let dates: string[];
  let empty: boolean;
  if (localProfileMode) {
    const view = await profileLocalView(depends, "reports");
    profile = view.profile;
    const rows = await profileRows<MirroredReport>("reports", profile);
    data = rows.find((row) => row.id === date) ?? null;
    dates = rows.map((row) => row.id).sort().reverse();
    empty = !view.ready;
  } else {
    [data, dates, empty] = await Promise.all([report(depends, date), reportDates(depends), mirrorEmpty()]);
  }
  const today = utcDay();
  if (!data && !empty && date !== today && !localProfileMode) {
    error(404, `There is no briefing for ${fmtDate(date)}. The app keeps the 60 most recent ones.`);
  }

  const sorted = dates.includes(date) ? dates : [...dates, date].sort((a, b) => b.localeCompare(a));
  const index = sorted.indexOf(date);

  return {
    date,
    today,
    profile,
    /** Whether today's briefing is in the mirror, so an older day can offer it when it arrives. */
    hasToday: dates.includes(today),
    report: data?.report ?? null,
    pipelineRun: data?.pipelineRun ?? null,
    // The sanitised digest of the run's step errors - source and kind, no text - which the warning
    // above the briefing renders from. A report mirrored before that field existed has none, hence
    // the fallback rather than a required field.
    ingestFailures: data?.ingestFailures ?? [],
    structured: data?.structured ?? null,
    reportHtml: data?.reportHtml ?? null,
    ratings: data?.ratings ?? {},
    readAt: data?.readAt ?? null,
    actions: data?.actions ?? [],
    // Newer dates sort first, so "next" (a later date) is the previous array entry.
    prevDate: sorted[index + 1] ?? null,
    nextDate: index > 0 ? sorted[index - 1] : null,
    latestDate: sorted[0] ?? null,
    mirrorEmpty: empty,
    /** The account has no briefing on any day (and has synced): a new account, not a missing day. */
    firstRun: !empty && dates.length === 0,
    /** The newest briefing, to read while today's is not there. */
    latest: data || localProfileMode ? null : ((await archive(depends))[0] ?? null),
  };
};
