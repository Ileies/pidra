/**
 * What to tell a reader whose briefing for a day is not there: the words and the state behind
 * `AwaitingBriefing.svelte`. Pure, so every moment of the morning can be tested without a clock.
 */
import { BRIEFING_WINDOW_MS, briefingDue, nextBriefing } from "$pipeline/config/schedule";
import { fmtDay, fmtTime, isoDay } from "#lib/format.js";

/** `GET /api/pipeline/status`, as much of it as the wait needs. */
export interface BriefingStatus {
  hasReport: boolean;
  run: { status: string; startedAt?: string | null } | null;
}

export type WaitKind =
  | "scheduled" // before the run, or a new account waiting for its first morning
  | "checking" // the run is due and the server has not answered yet
  | "due" // the job is under way, this account's turn has not come
  | "writing"
  | "loading" // written, not on this device yet
  | "failed"
  | "missed" // the job is over and wrote nothing
  | "offline";

export interface BriefingWait {
  kind: WaitKind;
  title: string;
  detail: string;
}

interface WaitInput {
  date: string;
  now: Date;
  /** Null until the server has answered. */
  status: BriefingStatus | null;
  offline: boolean;
  /** The account has no briefing on any day. */
  first: boolean;
  /**
   * When the account finished joining. The job picks its accounts when it starts, so one that joined after
   * that waits for the next morning. Undefined while unknown, null when nobody can say.
   */
  joinedAt?: string | null;
}

/** "today shortly after 06:30", in the reader's own time zone. */
function at(due: Date, now: Date): string {
  const day = isoDay(due);
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const name = day === isoDay(now) ? "today" : day === isoDay(tomorrow) ? "tomorrow" : `on ${fmtDay(due)}`;
  return `${name} shortly after ${fmtTime(due, false)}`;
}

export function briefingWait({ date, now, status, offline, first, joinedAt }: WaitInput): BriefingWait {
  const due = briefingDue(date);
  const next = at(nextBriefing(now), now);
  const subject = first ? "Your first briefing" : "Today's briefing";
  const run = status?.run?.status;

  const scheduled = (when: string): BriefingWait => ({
    kind: "scheduled",
    title: first ? `${subject} arrives ${when}` : `${subject} arrives shortly after ${fmtTime(due, false)}`,
    detail: first
      ? "Every morning PIDRA reads your mail and your sources, researches the news and writes you one briefing."
      : "It appears here by itself as soon as it is written.",
  });

  if (offline) {
    return now < due
      ? scheduled(at(due, now))
      : { kind: "offline", title: `${subject} is not on this device yet`, detail: "It loads by itself once the connection is back." };
  }
  if (status?.hasReport) return { kind: "loading", title: `${subject} is ready`, detail: "Loading it onto this device." };
  if (run === "running") {
    const started = status?.run?.startedAt;
    return {
      kind: "writing",
      title: `${subject} is being written`,
      detail: `${started ? `Started at ${fmtTime(started, false)}. ` : ""}It appears here by itself as soon as it is ready.`,
    };
  }
  if (run === "failed") {
    return { kind: "failed", title: `${subject} could not be written`, detail: `Something went wrong along the way. The next one is due ${next}.` };
  }
  if (now < due) return scheduled(at(due, now));
  // The run is due: from here the answer depends on the server, and for a new account on when it joined.
  if (!status || (first && joinedAt === undefined)) {
    return { kind: "checking", title: `Checking on ${first ? "your first" : "today's"} briefing`, detail: "One moment." };
  }
  const joinedLate = first && !!joinedAt && new Date(joinedAt) > due;
  if (!joinedLate && now.getTime() < due.getTime() + BRIEFING_WINDOW_MS) {
    return { kind: "due", title: `${subject} is on its way`, detail: "Briefings are written one after another, and yours has not started yet. It appears here by itself." };
  }
  if (first) return scheduled(next);
  return { kind: "missed", title: "There is no briefing today", detail: `None was written this morning. The next one is due ${next}.` };
}
