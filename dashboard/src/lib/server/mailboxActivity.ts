/**
 * How much mail each mailbox brings in and whether it can still be read, for `/settings/email-accounts` (online-only, read-only).
 *
 * Everything the ingest stores about a mailbox is keyed by its login (`raw_items.account_id`, `ingest_drops.account_id`, the
 * `ingest:imap:<login>` span), not by the account row: a changed login starts a new history, and two accounts with one login
 * on different hosts share theirs. `imap_mailbox_checkpoints` is not used: only the staged fixture intake writes it.
 */
import type { TenantId } from "$pipeline/db/tenant-id";
import { userQuery } from "#lib/server/postgres.js";
import { parseJsonb } from "#lib/jsonb.js";
import { ingestFailures, type StepAttempt } from "#lib/pipeline.js";
import { CHART_WEEKS, mailboxStatus, perWeek, PERIODS, type MailboxActivity, type PeriodKey, type PeriodStats } from "#lib/mailbox.js";
import type { EmailAccountRow } from "./emailAccounts";

/** Weekly buckets kept apart; everything older shares the last one, which only `total` and `since` read. */
const OLDER = PERIODS[PERIODS.length - 1].weeks;

type WeekRow = {
  login: string;
  /** Whole weeks before now, 0 = the last seven days. */
  week: number;
  received: number;
  used: number;
  dropped: number;
  lastAt: string | Date;
  firstReadAt: string | Date;
};
type AttemptRow = { login: string; status: string; at: string | Date; lastOkAt: string | Date | null; stepErrors: unknown };

const iso = (value: string | Date): string => new Date(value).toISOString();
const isoOrNull = (value: string | Date | null): string | null => (value === null ? null : iso(value));

/** Activity per account id. An account that was never read gets zeros, never a missing entry. */
export async function loadMailboxActivity(
  user: TenantId, accounts: Pick<EmailAccountRow, "id" | "user" | "disabledAt" | "oauthError" | "createdAt" | "updatedAt">[], now = Date.now(),
): Promise<Record<string, MailboxActivity>> {
  if (accounts.length === 0) return {};
  const logins = accounts.map((account) => account.user);
  const [weekRows, attemptRows] = await Promise.all([
    // One row per mail first: a discarded mail is logged again by every run whose lookback still covers it, and a mail can be
    // both logged and stored when the ignore list changed in between (the stored copy wins). `received_at` is the sender's
    // clock, so it is capped at the moment PIDRA read the mail.
    userQuery(user)<WeekRow>`
      WITH cited AS (
        SELECT DISTINCT raw_item_id FROM public.extractions WHERE user_id = ${user} AND included_in_report
      ), seen AS (
        SELECT r.account_id AS login, coalesce(r.message_id, r.id::text) AS mail, least(r.received_at, r.created_at) AS at,
               r.created_at AS read_at, c.raw_item_id IS NOT NULL AS used, false AS dropped
        FROM public.raw_items r LEFT JOIN cited c ON c.raw_item_id = r.id
        WHERE r.user_id = ${user} AND r.account_id = ANY(${logins})
        UNION ALL
        SELECT d.account_id, coalesce(d.message_id, d.id::text), least(d.received_at, d.created_at), d.created_at, false, true
        FROM public.ingest_drops d
        WHERE d.user_id = ${user} AND d.account_id = ANY(${logins})
      ), mails AS (
        SELECT DISTINCT ON (login, mail) login, at, read_at, used, dropped FROM seen ORDER BY login, mail, dropped, read_at
      )
      SELECT login, least(greatest(floor(extract(epoch FROM now() - at) / 604800), 0), ${OLDER}::int)::int AS week,
             count(*)::int AS received, count(*) FILTER (WHERE used)::int AS used, count(*) FILTER (WHERE dropped)::int AS dropped,
             max(at) AS "lastAt", min(read_at) AS "firstReadAt"
      FROM mails GROUP BY 1, 2`,
    // Spans exist since 2026-10-02. One left at `running` belongs to a run that died and says nothing about the mailbox.
    userQuery(user)<AttemptRow>`
      WITH attempts AS (
        SELECT substr(step, 13) AS login, status, started_at, run_id FROM public.pipeline_run_steps
        WHERE user_id = ${user} AND step LIKE 'ingest:imap:%' AND substr(step, 13) = ANY(${logins}) AND status IN ('ok', 'failed')
      ), worked AS (
        SELECT login, max(started_at) AS at FROM attempts WHERE status = 'ok' GROUP BY login
      )
      SELECT DISTINCT ON (a.login) a.login, a.status, a.started_at AS at, w.at AS "lastOkAt", r.step_errors AS "stepErrors"
      FROM attempts a
      LEFT JOIN worked w ON w.login = a.login
      LEFT JOIN public.pipeline_runs r ON r.user_id = ${user} AND r.id = a.run_id AND a.status = 'failed'
      ORDER BY a.login, a.started_at DESC`,
  ]);

  const weeksByLogin = Map.groupBy(weekRows, (row) => row.login);
  const attemptByLogin = new Map(attemptRows.map((row) => [row.login, row]));

  return Object.fromEntries(accounts.map((account) => [
    account.id,
    summarise(account, weeksByLogin.get(account.user) ?? [], attemptByLogin.get(account.user), now),
  ]));
}

function summarise(
  account: Pick<EmailAccountRow, "user" | "disabledAt" | "oauthError" | "createdAt" | "updatedAt">, rows: WeekRow[], attempt: AttemptRow | undefined, now: number,
): MailboxActivity {
  const times = rows.map((row) => Date.parse(iso(row.firstReadAt)));
  if (account.createdAt) times.push(Date.parse(iso(account.createdAt)));
  const since = times.length > 0 ? new Date(Math.min(...times)).toISOString() : null;
  const connectedWeeks = since === null ? 0 : (now - Date.parse(since)) / (7 * 86_400_000);

  const byWeek = new Map(rows.map((row) => [row.week, row]));
  const sum = (weeks: number, field: "received" | "used" | "dropped") =>
    rows.reduce((total, row) => (row.week < weeks ? total + row[field] : total), 0);
  const periods = Object.fromEntries(PERIODS.map(({ key, weeks }) => {
    const received = sum(weeks, "received");
    return [key, { received, used: sum(weeks, "used"), dropped: sum(weeks, "dropped"), perWeek: perWeek(received, weeks, since, now) }];
  })) as Record<PeriodKey, PeriodStats>;

  const failed = attempt?.status === "failed"
    ? ingestFailures(parseJsonb<StepAttempt[]>(attempt.stepErrors, [])).find((failure) => failure.source === `imap:${account.user}`)
    : undefined;

  return {
    status: mailboxStatus({
      disabled: account.disabledAt !== null,
      oauthError: account.oauthError,
      updatedAt: isoOrNull(account.updatedAt),
      lastAttempt: attempt ? { at: iso(attempt.at), ok: attempt.status === "ok" } : null,
    }),
    lastAttemptAt: attempt ? iso(attempt.at) : null,
    lastOkAt: isoOrNull(attempt?.lastOkAt ?? null),
    failure: attempt?.status === "failed" ? { kind: failed?.kind ?? "unknown", detail: failed?.detail ?? null } : null,
    lastMailAt: rows.length > 0 ? new Date(Math.max(...rows.map((row) => Date.parse(iso(row.lastAt))))).toISOString() : null,
    since,
    total: rows.reduce((total, row) => total + row.received, 0),
    weeks: Array.from({ length: CHART_WEEKS }, (_, index) => {
      const back = CHART_WEEKS - 1 - index;
      const received = byWeek.get(back)?.received;
      return received ?? (back < connectedWeeks ? 0 : null);
    }),
    periods,
  };
}

export interface MailboxSender {
  /** The sender's address, or the newsletter's name once its mail was read as news. */
  name: string;
  received: number;
  used: number;
  /** False when every mail was discarded on arrival, so `/sources/<name>` has nothing to show. */
  stored: boolean;
}

/** Who fills this mailbox, most mail first, over the chart's weeks. Discarded mail counts, so an ignored sender still shows. */
export function loadTopSenders(user: TenantId, login: string, limit = 8): Promise<MailboxSender[]> {
  return userQuery(user)<MailboxSender>`
    WITH cited AS (
      SELECT DISTINCT raw_item_id FROM public.extractions WHERE user_id = ${user} AND included_in_report
    ), seen AS (
      SELECT r.source_name AS name, coalesce(r.message_id, r.id::text) AS mail, least(r.received_at, r.created_at) AS at,
             c.raw_item_id IS NOT NULL AS used, false AS dropped
      FROM public.raw_items r LEFT JOIN cited c ON c.raw_item_id = r.id
      WHERE r.user_id = ${user} AND r.account_id = ${login}
      UNION ALL
      SELECT coalesce(d.source_name, lower(substring(d.sender FROM '<([^>]+)>')), d.sender), coalesce(d.message_id, d.id::text),
             least(d.received_at, d.created_at), false, true
      FROM public.ingest_drops d WHERE d.user_id = ${user} AND d.account_id = ${login}
    ), mails AS (
      SELECT DISTINCT ON (mail) name, at, used, dropped FROM seen ORDER BY mail, dropped
    )
    SELECT name, count(*)::int AS received, count(*) FILTER (WHERE used)::int AS used, bool_or(NOT dropped) AS stored
    FROM mails
    WHERE at > now() - make_interval(weeks => ${CHART_WEEKS}::int) AND name <> ''
    GROUP BY name ORDER BY received DESC, name LIMIT ${limit}`;
}
