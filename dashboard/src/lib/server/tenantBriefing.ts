// Tenant dashboard report reader: no server-side cache and no cross-tenant/date fallback.
import { userQuery } from "#lib/server/postgres.js";
import type { TenantId } from "$pipeline/db/tenant-id";
import type { ReportJson } from "$pipeline/pipeline/report-json";

interface BriefingRow {
  report_date: string;
  full_report: string | null;
  report_json: ReportJson | null;
  short_summary: string | null;
}

/** Pass server-verified identity and a route-normalized ISO date. Missing reports return null. */
export async function loadTenantBriefing(user: TenantId, reportDate: string): Promise<BriefingRow | null> {
  const [row] = await userQuery(user)<BriefingRow>`
    SELECT report_date::text, full_report, report_json, short_summary
    FROM public.daily_reports
    WHERE user_id = ${user} AND report_date = ${reportDate}::date
  `;
  return row ?? null;
}
