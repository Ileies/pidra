/**
 * Display grouping for the messages behind an open question (`/questions`): identical-looking
 * lines collapse into one with a count, and a date shows only when it adds something.
 */
import { fmtDay } from "#lib/format.js";

interface Source {
  from: string;
  subject: string | null;
  run_date: string;
}

export interface SourceGroup {
  from: string;
  subject: string | null;
  count: number;
  /** A day or a day range; null when every message is from `askedOn`, which the card already shows. */
  when: string | null;
}

/** Groups by sender and subject, in first-seen order. `askedOn` is the ISO date the card displays. */
export function groupSources(sources: readonly Source[], askedOn: string): SourceGroup[] {
  const groups = new Map<string, { from: string; subject: string | null; days: string[] }>();
  for (const { from, subject, run_date } of sources) {
    const key = JSON.stringify([from, subject]);
    const group = groups.get(key);
    if (group) group.days.push(run_date);
    else groups.set(key, { from, subject, days: [run_date] });
  }
  return [...groups.values()].map(({ from, subject, days }) => {
    const sorted = days.toSorted();
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    let when: string | null = null;
    if (first !== last) when = `${fmtDay(first)} - ${fmtDay(last)}`;
    else if (first !== askedOn) when = fmtDay(first);
    return { from, subject, count: days.length, when };
  });
}
