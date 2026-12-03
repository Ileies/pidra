// Final briefing persistence: an account-scoped write into Postgres, never a disk or network cache.
import { and, eq, inArray, sql } from "drizzle-orm";
import { dailyReports, extractions, pipelineRuns, rawItems } from "../db/schema";
import { type TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { parseReport } from "./report-json";
import { isUuid } from "../util/ids";
import { filterPrivateBriefingRefs } from "./tenant-briefing-refs";

export interface TenantReportDraft {
  date: string;
  markdown: string;
  summary: string;
  itemCount: number;
  included: number;
  tokensIn: number;
  tokensOut: number;
  aiCalls: number;
  webSearches: number;
  questionGateFired: boolean;
  /** Provided only by the staged private extract→briefing path. No external source is managed. */
  privateSelection?: {
    consideredIds: readonly string[];
    citedIds: readonly string[];
    sentNewsletterIds: readonly string[];
  };
}

const PRIVATE_SOURCES = ["personal_email", "sms", "newsletter"];

function prepareSelection(selection: NonNullable<TenantReportDraft["privateSelection"]>) {
  const considered = [...new Set(selection.consideredIds)];
  const cited = [...new Set(selection.citedIds)];
  const sent = [...new Set(selection.sentNewsletterIds)];
  const allowed = new Set(considered);
  if (considered.some((id) => !isUuid(id)) || [...cited,...sent].some((id) => !allowed.has(id))) {
    throw new Error("Invalid private briefing selection");
  }
  return { considered, cited, sent };
}

/**
 * Publish report and close its still-running job together. A lost, completed or foreign run
 * must not replace the report. Draft generation and parsing stay outside the transaction.
 */
export async function publishTenantReport(
  user: TenantId, runId: string, draft: TenantReportDraft, durationMs: number, scheduledJobId?: string,
): Promise<boolean> {
  const selection = draft.privateSelection ? prepareSelection(draft.privateSelection) : null;
  const checked = selection ? filterPrivateBriefingRefs(draft.markdown,selection.cited) : null;
  if (selection && (selection.cited.length !== draft.included || checked?.includedIds.length !== draft.included)) {
    throw new Error("Private briefing inclusion count differs from its validated refs");
  }
  const fullReport = checked?.text ?? draft.markdown;
  const reportJson = parseReport(fullReport, draft.date);
  const fields = {
    fullReport, reportJson,
    shortSummary: selection ? filterPrivateBriefingRefs(draft.summary,selection.cited).text : draft.summary,
    itemCount: draft.itemCount, itemsIncluded: draft.included, itemsFiltered: draft.itemCount - draft.included,
    tokensIn: draft.tokensIn, tokensOut: draft.tokensOut, aiCalls: draft.aiCalls,
    webSearchesRun: draft.webSearches, questionGateFired: draft.questionGateFired,
  };
  return withPipelineUser(user, async (tx) => {
    const [claimed] = await tx.update(pipelineRuns)
      .set({ status: "completed", completedAt: new Date().toISOString(), durationMs })
      .where(and(eq(pipelineRuns.userId, user), eq(pipelineRuns.id, runId),
        eq(pipelineRuns.runDate, draft.date), eq(pipelineRuns.status, "running")))
      .returning({ id: pipelineRuns.id });
    if (!claimed) return false;
    // Ref validation, old flag reset, final report and job completion are one short transaction.
    if (selection?.considered.length) {
      const { considered, cited, sent } = selection;
      const eligible = await tx.select({ id:extractions.id, type:rawItems.sourceType,
        gatePassed:extractions.gatePassed,aiFailed:extractions.aiFailed })
        .from(extractions)
        .innerJoin(rawItems,and(eq(rawItems.userId,extractions.userId),eq(rawItems.id,extractions.rawItemId),
          eq(rawItems.runDate,extractions.runDate)))
        .where(and(eq(extractions.userId,user),eq(extractions.runDate,draft.date),
          inArray(extractions.id,considered),inArray(rawItems.sourceType,PRIVATE_SOURCES)));
      const byId = new Map(eligible.map((row) => [row.id,row]));
      const unpassed = (id: string) => {
        const row = byId.get(id);
        return row?.gatePassed !== true || row.aiFailed === true;
      };
      if (byId.size !== considered.length || [...cited,...sent].some(unpassed)
        || sent.some((id) => byId.get(id)?.type !== "newsletter")) {
        throw new Error("The private briefing rows changed before publication");
      }
      const sameRun = and(eq(extractions.userId,user),eq(extractions.runDate,draft.date));
      const reset = await tx.update(extractions).set({ includedInReport:false })
        .where(and(sameRun,inArray(extractions.id,considered))).returning({id:extractions.id});
      if (reset.length !== considered.length) throw new Error("The private briefing rows changed before publication");
      if (cited.length) {
        await tx.update(extractions).set({ includedInReport:true }).where(and(sameRun,inArray(extractions.id,cited)));
      }
      if (sent.length) {
        await tx.update(extractions).set({ synthesisHandoff:"sent" }).where(and(sameRun,inArray(extractions.id,sent)));
      }
    }
    await tx.insert(dailyReports)
      .values({ userId: user, reportDate: draft.date, ...fields })
      .onConflictDoUpdate({ target: [dailyReports.userId, dailyReports.reportDate], set: fields });
    if (scheduledJobId !== undefined) {
      // This marker belongs to the current report version, not whichever run last touched its
      // date. Migration 0010 clears it on any payload rewrite, including an identical rerun.
      const [marked] = await tx.execute<{id:string}>(sql`
        UPDATE public.daily_reports AS d SET scheduled_run_id = ${runId}::uuid
        FROM public.jobs AS j
        WHERE d.user_id = ${user}::uuid AND d.report_date = ${draft.date}::date
          AND j.user_id = d.user_id AND j.run_date = d.report_date AND j.id = ${scheduledJobId}::uuid
          AND j.kind = 'private_briefing' AND j.status = 'running' AND j.run_id = ${runId}::uuid
        RETURNING d.id
      `);
      if (!marked) throw new Error("The scheduled report could not be linked to its exact run");
    }
    return true;
  });
}

/** Current caller only: an existing report for another account is indistinguishable from no report. */
export async function getTenantReport(user: TenantId, date: string) {
  const [row] = await withPipelineUser(user, (tx) => tx.select()
    .from(dailyReports)
    .where(and(eq(dailyReports.userId, user), eq(dailyReports.reportDate, date)))
    .limit(1));
  return row ?? null;
}
