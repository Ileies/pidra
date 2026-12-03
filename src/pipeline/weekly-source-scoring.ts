import { utcDay, daysAgo } from "../util/time";
import { sourceQuality, sourceDailyScores } from "../db";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { and, eq, gte, sql as drizzleSql } from "drizzle-orm";
import { trustComposite, trustFromComposite } from "./source-signal";

/**
 * The `source-scoring` job (src/job.ts): recomputes `source_quality.trust_score` and `quality_trend`
 * from `source_daily_scores` (30-day composite already on the row, 7-day recomputed here). Trust is
 * read by the gate next morning (`gate-items.ts`). Formulas: docs/scoring-formulas.md.
 */
export async function runWeeklySourceScoring(user: TenantId): Promise<void> {
  const today = utcDay();

  const [allSources, recentScores] = await Promise.all([
    withPipelineUser(user, (tx) => tx.select().from(sourceQuality).where(eq(sourceQuality.userId, user))),
    withPipelineUser(user, (tx) => tx
      .select({
        sourceName: sourceDailyScores.sourceName,
        compositeScore: sourceDailyScores.compositeScore,
        itemsReceived: sourceDailyScores.itemsReceived,
      })
      .from(sourceDailyScores)
      .where(and(eq(sourceDailyScores.userId, user), gte(sourceDailyScores.runDate, daysAgo(7))))),
  ]);
  console.log(`[WeeklyScoring] Processing ${allSources.length} source(s)`);

  const bySource = new Map<string, typeof recentScores>();
  for (const row of recentScores) {
    const rows = bySource.get(row.sourceName);
    if (rows) rows.push(row);
    else bySource.set(row.sourceName, [row]);
  }

  await Promise.all(allSources.map(async (source) => {
    if (source.compositeScore30d == null) return;

    // Compute 7-day composite to determine trend direction
    const recent7d = bySource.get(source.sourceName) ?? [];
    const totalWeight7d = recent7d.reduce((s, r) => s + (r.itemsReceived ?? 1), 0);
    const avg7d = totalWeight7d > 0
      ? recent7d.reduce((s, r) => s + (r.compositeScore ?? 0) * (r.itemsReceived ?? 1), 0) / totalWeight7d
      : null;

    const trustScore = trustFromComposite(trustComposite(source.compositeScore30d, avg7d, totalWeight7d));

    let qualityTrend = source.qualityTrend ?? "stable";
    let lastQualityShift = source.lastQualityShift;
    const prevTrend = qualityTrend;

    if (avg7d != null) {
      const diff = avg7d - source.compositeScore30d;
      if (diff > 0.5) qualityTrend = "improving";
      else if (diff < -0.5) qualityTrend = "declining";
      else qualityTrend = "stable";
    }

    if (qualityTrend !== prevTrend) lastQualityShift = today;

    await withPipelineUser(user, (tx) => tx
      .update(sourceQuality)
      .set({ trustScore, qualityTrend, lastQualityShift, updatedAt: drizzleSql`now()` })
      .where(and(eq(sourceQuality.userId, user), eq(sourceQuality.sourceName, source.sourceName))));

    console.log(`[WeeklyScoring] ${source.sourceName}: trustScore=${trustScore.toFixed(2)}, trend=${qualityTrend}`);
  }));
}
