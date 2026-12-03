// Local primary-calendar rehearsal only. The injected event listing is never an SDK/OAuth client.
import { and, eq, inArray } from "drizzle-orm";
import { usesDisposableTenantDatabase } from "../db";
import { rawItems, type StepAttemptError } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import { requireTenantId, type TenantId } from "../db/tenant-id";
import { isLocalDate } from "../util/time";
import {
  CALENDAR_SOURCE, calendarSnapshotRow, primaryCalendarWindow, type CalendarEvent, type CalendarProviderEvent, type PrimaryCalendarWindow,
} from "./calendar-events";
import { upsertRawSnapshot, type SnapshotRow } from "./raw-snapshot";

export type FixtureCalendarOptions = Readonly<{
  now: Date;
  listEvents: (request: PrimaryCalendarWindow) => Promise<readonly CalendarProviderEvent[]>;
}>;
type FixtureCalendarResult = { stored: number; rowIds: string[]; successful: number; failures: StepAttemptError[] };

function fixtureOwner(userId: TenantId, day: string) {
  if (process.env.PIDRA_TENANT_CALENDAR_FIXTURE !== "1" || !usesDisposableTenantDatabase()) {
    throw new Error("Private calendar intake requires the disposable database and explicit fixture flag");
  }
  if (!isLocalDate(day) || day.startsWith("0000-")) throw new TypeError("A valid fixture report date is required");
  return requireTenantId(userId);
}

export async function ingestTenantFixtureCalendar(
  userId: TenantId, day: string, options: FixtureCalendarOptions,
): Promise<FixtureCalendarResult> {
  const user = fixtureOwner(userId,day);
  const request = primaryCalendarWindow(new Date(options.now.getTime()));
  const failed = (reason: string): FixtureCalendarResult => ({
    stored:0,rowIds:[],successful:0,failures:[{
      step:"phase1",attempt:1,error:"calendar: "+reason,ts:request.timeMin,
    }],
  });
  let events: readonly CalendarProviderEvent[];
  try {
    // No database connection has been borrowed while the mock is waiting.
    events = await options.listEvents({...request});
  } catch {
    return failed("Calendar fixture socket unavailable");
  }
  try {
    if (events.length > request.maxResults) throw new Error("Synthetic calendar response exceeded the primary window size");
    const snapshot = new Map<string,SnapshotRow>();
    for (const remote of events) {
      if (!remote.id) continue;
      snapshot.set("calendar:" + remote.id,calendarSnapshotRow(remote.id,remote));
    }
    if (!snapshot.size) return {stored:0,rowIds:[],successful:1,failures:[]};
    const rows = await upsertRawSnapshot(user,day,"calendar",CALENDAR_SOURCE,[...snapshot.values()]);
    const byMessage = new Map(rows.map((row) => [row.messageId,row.id]));
    return {stored:rows.length,rowIds:[...snapshot.keys()].map((key)=>byMessage.get(key)!),successful:1,failures:[]};
  } catch {
    // The provider response, its private title/details and DB errors never leave this stage.
    return failed("Calendar fixture processing failed");
  }
}

/** Only rows returned by this run's successful refresh, with the same owner, day and source. */
export async function loadTenantFixtureCalendarRows(
  userId: TenantId, day: string, rowIds: readonly string[],
): Promise<CalendarEvent[]> {
  const user = fixtureOwner(userId,day);
  if (!rowIds.length) return [];
  const rows = await withPipelineUser(user,(tx) => tx.select({id:rawItems.id,content:rawItems.rawContent}).from(rawItems)
    .where(and(eq(rawItems.userId,user),eq(rawItems.runDate,day),eq(rawItems.sourceType,"calendar"),
      inArray(rawItems.id,rowIds))));
  const byId = new Map(rows.map((row)=>[row.id,row.content]));
  return [...new Set(rowIds)].flatMap((id) => {
    const content = byId.get(id);
    return content === null || content === undefined ? [] : [JSON.parse(content) as CalendarEvent];
  });
}
