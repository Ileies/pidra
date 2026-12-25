// Watches what one briefing run costs. It never limits a run (see `account-budget.ts`): a dear one is finished
// and delivered, and the owner, who pays the bill, gets a push. Called by `src/pipeline/run.ts` after every run.
import { eq, and, sum } from "drizzle-orm";
import { listAccounts } from "../auth/accounts";
import { pipelineRunSteps } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";
import { sendCostAlarm } from "../push";
import { errMessage } from "../util/text";
import { aiPrices, costUsd } from "./account-budget";

/** The dearest briefing measured before 2026-12-25 was 5.3 cents, so this is several times a heavy day. */
export const COST_ALARM_USD = 0.2;

/** The model cost of one run from its step rows, in USD. */
export async function runCostUsd(user: TenantId, runId: string, env: Record<string, string | undefined> = process.env): Promise<number> {
  const [row] = await withPipelineUser(user, (tx) => tx
    .select({ tokensIn: sum(pipelineRunSteps.tokensIn), tokensOut: sum(pipelineRunSteps.tokensOut) })
    .from(pipelineRunSteps)
    .where(and(eq(pipelineRunSteps.userId, user), eq(pipelineRunSteps.runId, runId))));
  return costUsd(Number(row?.tokensIn ?? 0), Number(row?.tokensOut ?? 0), aiPrices(env));
}

/** Tells the owner about a run over `COST_ALARM_USD`. Never throws: a briefing must not fail over its own bill. */
export async function watchRunCost(user: TenantId, runId: string, date: string, env: Record<string, string | undefined> = process.env): Promise<void> {
  try {
    const usd = await runCostUsd(user, runId, env);
    if (usd <= COST_ALARM_USD) return;
    console.warn(`[Cost] The run of ${date} for account ${user.slice(0, 8)} cost $${usd.toFixed(2)}`);
    const account = (await listAccounts()).find((a) => a.user === user);
    await sendCostAlarm(date, usd, account?.email ?? `account ${user.slice(0, 8)}`);
  } catch (err) {
    console.error(`[Cost] Could not check what the run of ${date} cost: ${errMessage(err)}`);
  }
}
