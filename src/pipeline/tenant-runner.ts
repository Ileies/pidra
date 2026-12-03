// Local tenant briefing orchestration. Legacy provider stages are not ready to be plugged in here.
import { z } from "zod";
import { span, traceTenantRun } from "../util/trace";
import { requireTenantId, type TenantId } from "../db/tenant-id";
import { publishTenantReport, type TenantReportDraft } from "./tenant-report-store";
import { beginTenantRun, finishTenantRun, sweepTenantStaleRuns } from "./tenant-run-store";
import { createRunProviderUsage, type RunProviderUsage } from "../usage/run-provider-meter";

type Drafting = (user: TenantId, date: string, usage: RunProviderUsage, runId: string) => Promise<Omit<TenantReportDraft, "date">>;

/**
 * The job caller provides a trusted tenant and its local report date. The draft callback may
 * use network and AI: it runs after the run claim commits, with no scoped DB connection held.
 */
export async function runTenantBriefing(
  user: TenantId, date: string, buildDraft: Drafting, scheduledJobId?: string,
): Promise<"completed" | "already_running" | "no_longer_running"> {
  const tenant = requireTenantId(user);
  const localDate = z.iso.date().parse(date);
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);
  await sweepTenantStaleRuns(tenant).catch(() => {
    console.warn("[pipeline] Could not close abandoned scoped runs");
  });
  const run = await beginTenantRun(tenant, localDate, scheduledJobId);
  if (!run) return "already_running";
  try {
    return await traceTenantRun(tenant, run, async () => {
      const usage = createRunProviderUsage(tenant,run);
      const draft = await span("draft", () => buildDraft(tenant, localDate, usage, run));
      return await publishTenantReport(tenant, run, { ...draft, date: localDate }, elapsed(), scheduledJobId)
        ? "completed" : "no_longer_running";
    });
  } catch {
    // A provider error can include the draft or request in its message. Persist only a fixed key.
    try { await finishTenantRun(tenant, run, "failed", { failedStep: "briefing", durationMs: elapsed() }); }
    catch { throw new Error("Briefing generation failed and run status could not be updated"); }
    throw new Error("Briefing generation failed");
  }
}
