import { sql, userQuery } from "#lib/server/postgres.js";
import type { TenantId } from "$pipeline/db/tenant-id";

// Keys of the `notification_reads` table (dashboard-only notifications, docs/architecture-rules.md).
export function reportNotificationKey(date: string): string {
  return `report:${date}`;
}

export function runNotificationKey(id: string): string {
  return `run:${id}`;
}

/** The one writer for notification acknowledgements. */
export async function acknowledgeNotification(key: string): Promise<void> {
  await sql()`
    INSERT INTO notification_reads (notification_key, read_at)
    VALUES (${key}, now())
    ON CONFLICT (user_id, notification_key) DO UPDATE SET read_at = EXCLUDED.read_at
  `;
}

/** Only acknowledge an existing report of this account, and retain its first read time. */
export async function acknowledgeTenantReport(user: TenantId, date: string): Promise<void> {
  await userQuery(user)`
    INSERT INTO public.notification_reads (user_id, notification_key, read_at)
    SELECT user_id, ${reportNotificationKey(date)}, now()
    FROM public.daily_reports WHERE user_id = ${user} AND report_date = ${date}::date
    ON CONFLICT (user_id, notification_key) DO NOTHING
  `;
}
