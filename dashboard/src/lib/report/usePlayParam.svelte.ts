import { offline } from "#lib/offline/state.svelte.js";
import { reportPlayer } from "#lib/report/player.svelte.js";
import { takeSearchParam } from "#lib/takeSearchParam.svelte.js";

/**
 * The notification's "Play briefing" button opens `/<date>?play=1`: start the player once, then drop
 * the param so a reload or back-navigation does not start it again. Call during component init.
 * Offline, or with no structured body, it only drops the param (speaking a chapter the first time
 * needs the server). If the browser refuses autoplay the player is already open, and one tap on its
 * play control continues.
 */
export function usePlayParam(args: () => { date: string; structured: boolean }) {
  takeSearchParam("play", (value) => {
    const { date, structured } = args();
    if (value === "1" && structured && !offline.isOffline) reportPlayer.start(date);
  });
}
