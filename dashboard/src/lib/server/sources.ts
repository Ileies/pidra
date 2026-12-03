import { utcDay } from "$pipeline/util/time";
import { userQuery } from "#lib/server/postgres.js";
import type { TenantId } from "$pipeline/db/tenant-id";

/**
 * Hard delete of everything `/sources` knows about a source: its quality row, daily scores and
 * polling/matching config, in one statement. Nothing remembers it afterwards, so a later mail
 * from the same sender starts a brand-new entry. Past reports and the data behind them
 * (`raw_items`, `extractions`, feedback) are pipeline history and stay.
 */
export async function deleteSource(user: TenantId, sourceName: string): Promise<void> {
  await userQuery(user)`
    WITH scores AS (
      DELETE FROM public.source_daily_scores WHERE user_id = ${user} AND source_name = ${sourceName}
    ), quality AS (
      DELETE FROM public.source_quality WHERE user_id = ${user} AND source_name = ${sourceName}
    ), feeds AS (
      DELETE FROM public.rss_feeds WHERE user_id = ${user} AND source_name = ${sourceName}
    )
    DELETE FROM public.newsletter_sender_rules WHERE user_id = ${user} AND source_name = ${sourceName}
  `;
}

/** Disabled sources are excluded from extraction; the row is created if the source has none yet. */
export async function setSourceActive(user: TenantId, sourceName: string, isActive: boolean, reason?: string): Promise<void> {
  const today = utcDay();
  const disabledAt = isActive ? null : today;
  const disabledReason = isActive ? null : (reason ?? null);
  await userQuery(user)`
    INSERT INTO public.source_quality (user_id, source_name, is_active, disabled_at, disabled_reason)
    VALUES (${user}, ${sourceName}, ${isActive}, ${disabledAt}::date, ${disabledReason})
    ON CONFLICT (user_id, source_name) DO UPDATE SET
      is_active = EXCLUDED.is_active,
      disabled_at = EXCLUDED.disabled_at,
      disabled_reason = EXCLUDED.disabled_reason
  `;
}
