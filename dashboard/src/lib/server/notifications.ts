import { userQuery } from "#lib/server/postgres.js";
import type { TenantId } from "$pipeline/db/tenant-id";

// Keys of the `notification_reads` table (dashboard-only notifications, docs/architecture-rules.md).
export function reportNotificationKey(date: string): string {
  return `report:${date}`;
}

export function runNotificationKey(id: string): string {
  return `run:${id}`;
}

/** The writer for run acknowledgements (`run:<id>`); the account's latest read time wins. */
export async function acknowledgeNotification(user: TenantId, key: string): Promise<void> {
  await userQuery(user)`
    INSERT INTO public.notification_reads (user_id, notification_key, read_at)
    VALUES (${user}, ${key}, now())
    ON CONFLICT (user_id, notification_key) DO UPDATE SET read_at = EXCLUDED.read_at
  `;
}

/** Only acknowledges an existing report of this account; the latest read time wins. */
export async function acknowledgeTenantReport(user: TenantId, date: string): Promise<void> {
  await userQuery(user)`
    INSERT INTO public.notification_reads (user_id, notification_key, read_at)
    SELECT user_id, ${reportNotificationKey(date)}, now()
    FROM public.daily_reports WHERE user_id = ${user} AND report_date = ${date}::date
    ON CONFLICT (user_id, notification_key) DO UPDATE SET read_at = EXCLUDED.read_at
  `;
}
