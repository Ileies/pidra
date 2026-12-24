/**
 * What `/settings/email-accounts` and its detail page say about a mailbox: the averaging periods, the activity shape
 * `#lib/server/mailboxActivity.ts` fills, and the one place that decides whether a mailbox is healthy.
 */
import type { MailboxKind } from "$pipeline/config/mailbox-kinds";
import type { Tone } from "#lib/components/Badge.svelte";
import type { IngestFailureKind } from "#lib/pipeline.js";

/** Same names as `MAIL_OAUTH` in `src/ingest/mail-oauth.ts`, which cannot be imported here (it needs `node:crypto`). */
export const PROVIDER_NAMES = { google: "Google", microsoft: "Microsoft" } as const;

/** What the reader picks per mailbox; `short` is the form for the accounts table. */
export const MAILBOX_KIND_INFO: Record<MailboxKind, { label: string; short: string; hint: string }> = {
  personal: {
    label: "Personal account", short: "Personal",
    hint: "Mail that needs you appears in the briefing. Newsletters are read as news.",
  },
  work: {
    label: "Work account", short: "Work",
    hint: "Like a personal account, but judged as work: colleagues and clients count, cold sales and recruiting mail is spam.",
  },
  news: {
    label: "Mostly newsletters", short: "Newsletters",
    hint: "Every mailing list is read as news straight away. Other mail is still checked for what needs you.",
  },
  spam: {
    label: "Spam account", short: "Spam",
    hint: "For sign-ups you do not trust. Only urgent mail and newsletters you named under Newsletters appear, and PIDRA never asks about it.",
  },
};

/** Spans the per-week average can be taken over, in whole weeks counted back from now. */
export const PERIODS = [
  { key: "4w", weeks: 4, label: "4 weeks" },
  { key: "12w", weeks: 12, label: "12 weeks" },
  { key: "1y", weeks: 52, label: "1 year" },
] as const;
export type PeriodKey = (typeof PERIODS)[number]["key"];

/** Bars in the weekly volume chart. */
export const CHART_WEEKS = 12;

export interface PeriodStats {
  /** Distinct mails that arrived, including the ones ingest discarded. */
  received: number;
  /** Of those, how many a briefing cited. */
  used: number;
  /** Of those, how many ingest discarded before extraction (`ingest_drops`). */
  dropped: number;
  /** Average per week over the part of the period the mailbox was connected; null below one full week. */
  perWeek: number | null;
}

export type MailboxStatus = "off" | "working" | "reconnect" | "failed" | "changed" | "unread";

export interface MailboxActivity {
  status: MailboxStatus;
  /** The latest pipeline read, whatever came of it, and the latest one that worked. */
  lastAttemptAt: string | null;
  lastOkAt: string | null;
  /** Why the latest read failed; null when it worked. `detail` is the raw message, for this online-only page alone. */
  failure: { kind: IngestFailureKind; detail: string | null } | null;
  lastMailAt: string | null;
  /** Start of what PIDRA knows about this mailbox: connected, or first read if that was earlier. */
  since: string | null;
  /** Distinct mails ever seen. */
  total: number;
  /** Mails per week for the last `CHART_WEEKS` weeks, oldest first; null for a week before `since`. */
  weeks: (number | null)[];
  periods: Record<PeriodKey, PeriodStats>;
}

export const STATUS: Record<MailboxStatus, { label: string; tone: Tone }> = {
  off: { label: "Off", tone: "muted" },
  working: { label: "Working", tone: "success" },
  reconnect: { label: "Reconnect needed", tone: "warning" },
  failed: { label: "Last read failed", tone: "error" },
  changed: { label: "Changed, not read yet", tone: "muted" },
  unread: { label: "Not read yet", tone: "muted" },
};

/** The states only the reader can fix. */
export const needsAttention = (status: MailboxStatus): boolean => status === "reconnect" || status === "failed";

/**
 * A mailbox that is switched off is just off: nothing reads it, so nothing about it needs fixing. Then a dead OAuth grant outranks
 * the rest. A failed read counts only until the account is changed (a new password, a reconnect bumps `updatedAt`): from then on
 * the old failure says nothing about the new settings.
 */
export function mailboxStatus(input: {
  disabled: boolean;
  oauthError: string | null;
  updatedAt: string | null;
  lastAttempt: { at: string; ok: boolean } | null;
}): MailboxStatus {
  const { disabled, oauthError, updatedAt, lastAttempt } = input;
  if (disabled) return "off";
  if (oauthError) return "reconnect";
  if (!lastAttempt) return "unread";
  if (lastAttempt.ok) return "working";
  return updatedAt !== null && Date.parse(updatedAt) > Date.parse(lastAttempt.at) ? "changed" : "failed";
}

const WEEK_MS = 7 * 86_400_000;

/**
 * Mails per week over the last `weeks` weeks, divided only by the time the mailbox was known (`since`), so a mailbox
 * added last month is not averaged over a year. Null below one week: a rate from two days is noise.
 */
export function perWeek(received: number, weeks: number, since: string | null, now: number): number | null {
  if (since === null) return null;
  const covered = Math.min(weeks, (now - Date.parse(since)) / WEEK_MS);
  return covered < 1 ? null : received / covered;
}

/** First and last moment of chart bar `index` (oldest first), as the dates to name it by. */
export function weekRange(index: number, now: number): { from: Date; to: Date } {
  const back = CHART_WEEKS - 1 - index;
  return { from: new Date(now - (back + 1) * WEEK_MS), to: new Date(now - back * WEEK_MS) };
}
