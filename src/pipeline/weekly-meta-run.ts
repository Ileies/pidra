// The `meta-run` job (src/job.ts): weekly analytics of the last Mon-Sun week, sent with the effective
// prompts to the model, which proposes prompt changes. The proposal is only saved as a `global` note
// (never applied; a prompt only changes through `propose_prompt_version`, confirmed on /skills,
// see docs/architecture-rules.md).
import { daysAgo, addDays } from "../util/time";
import { dailyReports, feedbackEvents, activeTopics, sourceQuality } from "../db";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { createNote } from "../notes/store";
import { ownerUserId } from "../db/owner";
import { PROPOSAL_PREFIX } from "../notes/select";
import { and, gte, lte, eq, sql as drizzleSql, desc, count, type SQL } from "drizzle-orm";
import { PROMPT_SECTIONS, resolveActivePrompts } from "../ai/active-prompts";
import { synthesize } from "../ai/openai";

export interface WeeklyAnalytics {
  weekStart: string;
  weekEnd: string;
  runsCompleted: number;
  avgDuration?: number;
  totalTokensIn: number;
  totalTokensOut: number;
  totalAiCalls: number;
  totalWebSearches: number;
  avgItemsIngested: number;
  avgIncludeRate: number;
  topSources: { name: string; avgComposite: number }[];
  bottomSources: { name: string; avgComposite: number }[];
  feedbackPlus: number;
  feedbackMinus: number;
  activeTopicCount: number;
  resolvedTopicCount: number;
}

/** Topics of `user` matching `where`, counted. */
async function countTopics(user: TenantId, where: SQL | undefined): Promise<number> {
  const [row] = await withPipelineUser(user, (tx) => tx.select({ c: count() }).from(activeTopics)
    .where(and(eq(activeTopics.userId, user), where)));
  return Number(row.c);
}

async function computeWeeklyAnalytics(user: TenantId, weekStart: string): Promise<WeeklyAnalytics> {
  const weekEnd = addDays(weekStart, 6);

  const [reports, [feedbackRow], activeTopicCount, resolvedTopicCount, sourcesAll] = await Promise.all([
    withPipelineUser(user, (tx) => tx
      .select()
      .from(dailyReports)
      .where(and(eq(dailyReports.userId, user), gte(dailyReports.reportDate, weekStart), lte(dailyReports.reportDate, weekEnd)))),
    withPipelineUser(user, (tx) => tx
      .select({
        plus: drizzleSql<number>`count(*) filter (where event_type = 'explicit_plus')`,
        minus: drizzleSql<number>`count(*) filter (where event_type = 'explicit_minus')`,
      })
      .from(feedbackEvents)
      .where(and(
        eq(feedbackEvents.userId, user),
        gte(drizzleSql`(created_at AT TIME ZONE 'UTC')::date`, drizzleSql`${weekStart}::date`),
        lte(drizzleSql`(created_at AT TIME ZONE 'UTC')::date`, drizzleSql`${weekEnd}::date`),
      ))),
    countTopics(user, eq(activeTopics.status, "active")),
    countTopics(user, and(
      eq(activeTopics.status, "resolved"),
      gte(activeTopics.lastUpdated, weekStart),
      lte(activeTopics.lastUpdated, weekEnd),
    )),
    withPipelineUser(user, (tx) => tx
      .select({ sourceName: sourceQuality.sourceName, score: sourceQuality.compositeScore30d })
      .from(sourceQuality)
      .where(and(eq(sourceQuality.userId, user), eq(sourceQuality.isActive, true)))
      .orderBy(desc(sourceQuality.compositeScore30d))),
  ]);

  const totalTokensIn = reports.reduce((s, r) => s + (r.tokensIn ?? 0), 0);
  const totalTokensOut = reports.reduce((s, r) => s + (r.tokensOut ?? 0), 0);
  const totalAiCalls = reports.reduce((s, r) => s + (r.aiCalls ?? 0), 0);
  const totalWebSearches = reports.reduce((s, r) => s + (r.webSearchesRun ?? 0), 0);
  const avgItemsIngested = reports.length ? reports.reduce((s, r) => s + (r.itemCount ?? 0), 0) / reports.length : 0;

  const totalIncluded = reports.reduce((s, r) => s + (r.itemsIncluded ?? 0), 0);
  const totalItems = reports.reduce((s, r) => s + (r.itemCount ?? 0), 0);
  const avgIncludeRate = totalItems > 0 ? totalIncluded / totalItems : 0;

  const topSources = sourcesAll.slice(0, 3).map((s) => ({ name: s.sourceName, avgComposite: s.score ?? 0 }));
  const bottomSources = [...sourcesAll].reverse().slice(0, 3).map((s) => ({ name: s.sourceName, avgComposite: s.score ?? 0 }));

  return {
    weekStart,
    weekEnd,
    runsCompleted: reports.length,
    totalTokensIn,
    totalTokensOut,
    totalAiCalls,
    totalWebSearches,
    avgItemsIngested: Math.round(avgItemsIngested),
    avgIncludeRate: Math.round(avgIncludeRate * 100) / 100,
    topSources,
    bottomSources,
    feedbackPlus: Number(feedbackRow?.plus ?? 0),
    feedbackMinus: Number(feedbackRow?.minus ?? 0),
    activeTopicCount,
    resolvedTopicCount,
  };
}

async function generatePromptDiff(analytics: WeeklyAnalytics): Promise<string | null> {
  // The effective prompts, not just the rows in `prompt_versions`. The table is empty until the
  // first version is approved, and reviewing nothing was the wrong answer for that state: the
  // baselines in the code are what the week actually ran on.
  const effective = await resolveActivePrompts(ownerUserId());

  const analyticsText = `
Weekly PIDRA Analytics (${analytics.weekStart} to ${analytics.weekEnd}):
- Runs completed: ${analytics.runsCompleted}/7
- Avg items ingested: ${analytics.avgItemsIngested} | Include rate: ${(analytics.avgIncludeRate * 100).toFixed(0)}%
- Tokens in: ${analytics.totalTokensIn.toLocaleString()} | Tokens out: ${analytics.totalTokensOut.toLocaleString()} | AI calls: ${analytics.totalAiCalls}
- Web searches: ${analytics.totalWebSearches}
- User feedback: +${analytics.feedbackPlus} / -${analytics.feedbackMinus}
- Active topics: ${analytics.activeTopicCount} | Resolved this week: ${analytics.resolvedTopicCount}
- Top sources: ${analytics.topSources.map((s) => `${s.name} (${s.avgComposite.toFixed(1)})`).join(", ")}
- Bottom sources: ${analytics.bottomSources.map((s) => `${s.name} (${s.avgComposite.toFixed(1)})`).join(", ")}
`.trim();

  const promptSummary = PROMPT_SECTIONS
    .map((section) => {
      const p = effective[section];
      const label = p.source === "db" ? `v${p.version}` : "code baseline";
      return `=== ${section} (${label}) ===\n${p.text.slice(0, 600)}${p.text.length > 600 ? "…" : ""}`;
    })
    .join("\n\n");

  const { text } = await synthesize(
    "You are a prompt engineer for a personal morning briefing system. Analyze the weekly performance analytics and the prompts the week actually ran on. Each prompt is labelled either with its approved version number or as 'code baseline', which means no version has been approved for that section yet. Suggest specific, targeted improvements to the prompts that would improve relevance scoring, reduce false positives, or better capture what the user values. Output ONLY a structured diff proposal - for each change: which section, what to change, and why. Nothing you propose is applied automatically: a human reviews it and approves it as a new version. Be conservative: only suggest changes with clear evidence from the analytics. If no changes are warranted, say so explicitly.",
    `${analyticsText}\n\n${promptSummary}`,
    // The cap covers reasoning tokens too, so it sits well above the proposal itself.
    { reasoningEffort: "high", maxOutputTokens: 8000 },
  );

  return text || null;
}

export async function runWeeklyMetaRun(user: TenantId): Promise<void> {
  const today = new Date();
  // Compute analytics for the week that just ended (Mon–Sun)
  const dayOfWeek = today.getUTCDay(); // 0=Sun
  const daysBack = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
  const weekStart = daysAgo(daysBack + 7, today);

  console.log(`[meta-run] Computing weekly analytics for week of ${weekStart}`);

  const analytics = await computeWeeklyAnalytics(user, weekStart);

  console.log(`[meta-run] ${analytics.runsCompleted} runs | +${analytics.feedbackPlus}/-${analytics.feedbackMinus} feedback`);

  const diff = await generatePromptDiff(analytics);

  if (diff) {
    await createNote(ownerUserId(), { content: `${PROPOSAL_PREFIX} (${analytics.weekStart}):\n\n${diff}`, scope: "global" }, { by: "system" });
    console.log(`[meta-run] Prompt diff saved to notes`);
  } else {
    console.log(`[meta-run] No prompt changes suggested`);
  }
}
