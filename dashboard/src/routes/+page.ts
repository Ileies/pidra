import type { PageLoad } from "./$types";
import { redirect } from "@sveltejs/kit";
import { utcDay } from "#lib/format.js";
import { localProfileMode } from "#lib/offline/profile-mode.js";
import { profileLocalView, profileRows } from "#lib/offline/profile-runtime.js";
import type { MirroredReport } from "#lib/mirror/types.js";
import { mirrorEmpty, reportDates } from "#lib/offline/repo.js";

/**
 * `/` never waits. Today when today is mirrored, otherwise the newest
 * mirrored date: offline overnight today's briefing was never fetched, and an empty "no
 * report yet" page when yesterday's is in the mirror is the wrong answer. It must not pull the
 * snapshot before deciding (slow cold start). If a background sync brings today's report while
 * yesterday's is open, that page offers it. Redirects to `/[date]`.
 *
 * An empty mirror is the one case with nothing to decide from. The load then returns, the layout
 * shows the first-sync state, and the sync that fills the mirror re-runs this load (`mirror:status`),
 * which then redirects.
 */
export const ssr = false;

export const load: PageLoad = async ({ depends }) => {
  let dates: string[];
  if (localProfileMode) {
    const { profile, ready } = await profileLocalView(depends, "reports");
    if (!profile || !ready) return { mirrorEmpty: true, profile };
    dates = (await profileRows<MirroredReport>("reports", profile)).map((row) => row.id).sort().reverse();
  } else {
    const [legacyDates, empty] = await Promise.all([reportDates(depends), mirrorEmpty()]);
    if (empty) return { mirrorEmpty: true, profile: null };
    dates = legacyDates;
  }

  const today = utcDay();
  redirect(307, `/${dates.includes(today) ? today : (dates[0] ?? today)}`);
};
