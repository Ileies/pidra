/**
 * When the morning briefing run starts. The `pidra-pipeline` systemd timer (hosts/pronix/pidra.nix in the
 * nixos flake) is what actually schedules it: change both together. Read by the dashboard to say when the
 * next briefing arrives; nothing here starts a run.
 */
import { addDays, utcDay, zonedToIso } from "../util/time";

const BRIEFING_TIME = "06:30";
const BRIEFING_ZONE = "Europe/Berlin";

/** How long after its start the job may still be writing: the unit's own runtime limit, all accounts included. */
export const BRIEFING_WINDOW_MS = 3 * 3_600_000;

/** The instant the run for `date` (a UTC day, `YYYY-MM-DD`) starts. */
export function briefingDue(date: string): Date {
  return new Date(zonedToIso(`${date}T${BRIEFING_TIME}`, BRIEFING_ZONE)!);
}

/** The first scheduled start after `now`. */
export function nextBriefing(now: Date): Date {
  const today = briefingDue(utcDay(now));
  return today > now ? today : briefingDue(addDays(utcDay(now), 1));
}
