// Phase 6: writes the day's report and the memory derived from it, after all synthesis. Called by
// `run.ts`. Order matters: refs are resolved first (they decide `included_in_report`), the report
// row is written, then the Section 1/2 SYSTEM blocks, source scores and contact counts are
// updated from it. Re-runnable: `daily_reports` is upserted and
// `included_in_report` is reset before it is set. Details: docs/operations.md.
import { dailyReports, extractions } from "../db";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { and, eq, inArray } from "drizzle-orm";
import type { SynthesisResult } from "./phase5-synthesis";
import { parseReport } from "./report-json";
import { assembleBriefingMarkdown, briefingSummary } from "./report-markdown";
import { resolveReportRefs } from "./phase6/refs";
import { parseSystemBlock, applySection1SystemBlock, applySection2SystemBlock, type Section1System, type Section2System } from "./phase6/system-block";
import { writeSourceDailyScores } from "./phase6/source-scoring";
import { ageTopics } from "./topic-lifecycle";
import { incrementContactEmailCounts } from "./phase6/contacts";

export async function runPhase6(
  user: TenantId,
  runDate: string,
  synthesis: SynthesisResult,
  itemCount: number,
  itemsIncluded: number,
  questionGateFired = false,
  webSearchesRun = 0,
): Promise<string> {
  console.log("[Phase 6] Writing memory and report");

  const rawReport = assembleBriefingMarkdown(runDate, synthesis);
  const { report: fullReport, includedIds } = await resolveReportRefs(user, rawReport, runDate);

  // `included_in_report` is the ground truth for source trust: which items actually reached
  // the user, not which ones merely scored well. Reset first so a re-run of this phase is
  // idempotent rather than cumulative.
  await withPipelineUser(user, async (tx) => {
    await tx.update(extractions).set({ includedInReport: false })
      .where(and(eq(extractions.userId, user), eq(extractions.runDate, runDate)));
    if (includedIds.length > 0) {
      await tx.update(extractions).set({ includedInReport: true })
        .where(and(eq(extractions.userId, user), inArray(extractions.id, includedIds)));
    }
  });

  // The caller only knows how many items were handed to synthesis. Now that the refs are
  // resolved, the real figure is available; fall back to the caller's estimate if the model
  // emitted no usable anchors at all.
  const refsUsable = includedIds.length > 0;
  const reportItemsIncluded = refsUsable ? includedIds.length : itemsIncluded;

  // The structured form of the report, parsed from the markdown the model just produced. No
  // second AI call: the shape is fixed by the synthesis prompts, so this is a heading walk.
  // A parse failure means the prompt and the parser have drifted; the column stays null and the
  // dashboard renders the markdown as before rather than showing an empty page.
  const reportJson = parseReport(fullReport, runDate);
  if (!reportJson) {
    console.warn("[Phase 6] Report did not parse into report_json - the dashboard will fall back to markdown");
  }

  const shortSummary = briefingSummary(synthesis.section1);

  await withPipelineUser(user, (tx) => tx.insert(dailyReports).values({
    userId: user,
    reportDate: runDate,
    fullReport,
    reportJson,
    shortSummary,
    itemCount,
    itemsIncluded: reportItemsIncluded,
    itemsFiltered: itemCount - reportItemsIncluded,
    tokensIn: synthesis.tokensIn,
    tokensOut: synthesis.tokensOut,
    aiCalls: synthesis.aiCalls,
    questionGateFired,
    webSearchesRun,
  }).onConflictDoUpdate({
    target: [dailyReports.userId, dailyReports.reportDate],
    set: {
      fullReport,
      reportJson,
      shortSummary,
      tokensIn: synthesis.tokensIn,
      tokensOut: synthesis.tokensOut,
    },
  }));

  // The SYSTEM blocks are machine-readable HTML comments the model appends to each section
  // (topic updates and skill suggestions); `report-json.ts` strips them from the displayed report.
  const s1System = parseSystemBlock<Section1System>(synthesis.section1);
  if (s1System) await applySection1SystemBlock(user, s1System, runDate);
  await ageTopics(user, runDate);

  const s2System = parseSystemBlock<Section2System>(synthesis.section2);
  if (s2System) await applySection2SystemBlock(user, s2System);

  await writeSourceDailyScores(user, runDate, refsUsable);
  await incrementContactEmailCounts(user, runDate);

  console.log("[Phase 6] Done");
  return fullReport;
}
