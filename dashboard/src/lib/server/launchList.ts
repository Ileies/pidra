// The launch list: addresses left on the public homepage (`/home`) for the one email that says PIDRA is
// open. Visitors have no account, so these queries run without a user scope on a table that has none
// (`launch_signups`, migration 0024). PIDRA sends no mail: the operator takes the list from `/admin`.
import { parseMailAddress } from "#lib/mailAddress.js";
import { sql } from "./postgres.js";

const WINDOW_MS = 60 * 60_000;
/** Generous on purpose: an office or a campus shares one address. */
const PER_IP = 20;
/** Bounds what a botnet can write per hour, and with it how many addresses the map below can hold. */
const OVERALL = 2_000;
const hits = new Map<string, { count: number; until: number }>();

/** Tries in the running window. Fixed windows, in memory like the login's counters: a restart only forgives. */
function tries(key: string): number {
  const hit = hits.get(key);
  return hit && hit.until > Date.now() ? hit.count : 0;
}

function count(key: string): void {
  const now = Date.now();
  if (hits.size >= 1_000) for (const [k, hit] of hits) if (hit.until <= now) hits.delete(k);
  const hit = hits.get(key);
  if (hit && hit.until > now) hit.count++;
  else hits.set(key, { count: 1, until: now + WINDOW_MS });
}

export type ListOutcome = "ok" | "invalid" | "limited";

/** Runs `write` with the normalised address unless it is malformed or the caller writes too often. Database errors throw. */
async function change(input: string, ip: string, write: (email: string) => Promise<unknown>): Promise<ListOutcome> {
  const email = parseMailAddress(input)?.address.toLowerCase();
  if (!email || email.length > 254) return "invalid";
  // A refused try counts nowhere, or one client could use up the overall limit and shut the form for everyone.
  if (tries(ip) >= PER_IP || tries("all") >= OVERALL) return "limited";
  count(ip);
  count("all");
  await write(email);
  return "ok";
}

/** Adds an address. One that is already listed answers the same, so the form never tells who signed up. */
export const joinLaunchList = (input: string, ip: string) =>
  change(input, ip, (email) => sql()`INSERT INTO launch_signups (email) VALUES (${email}) ON CONFLICT DO NOTHING`);

/** Removes an address, answering the same whether or not it was listed. */
export const leaveLaunchList = (input: string, ip: string) =>
  change(input, ip, (email) => sql()`DELETE FROM launch_signups WHERE email = ${email}`);

export interface LaunchList {
  emails: string[];
  /** The newest sign-up's exact time as Postgres prints it, to hand back to `clearLaunchList`; null when empty. */
  until: string | null;
}

/** Everyone waiting, oldest first. Admin only. */
export async function launchList(): Promise<LaunchList> {
  const rows = await sql()<{ email: string; at: string }[]>`
    SELECT email, created_at::text AS at FROM launch_signups ORDER BY created_at, email`;
  return { emails: rows.map((row) => row.email), until: rows.at(-1)?.at ?? null };
}

/**
 * Deletes what the operator has seen (up to `until`), so an address that arrived since is not lost. Returns the count.
 * `::text` first: the driver sends a timestamptz parameter through a Date, which drops the microseconds and so the last row.
 */
export async function clearLaunchList(until: string): Promise<number> {
  return (await sql()`DELETE FROM launch_signups WHERE created_at <= ${until}::text::timestamptz`).count;
}
