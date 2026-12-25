// Per-account daily cap on the shared model bill. The owner is never capped (it is their own bill);
// every other account is, once `ACCOUNT_DAILY_AI_BUDGET_USD` is set. Web searches are not shared: each
// account pays for them with its own key (`src/search/account-key.ts`).
import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import { isOwnerAccount } from "../db/owner";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";
import { utcDay } from "../util/time";

/** An account has used its share for the UTC day. A `BudgetExceeded` is a skip, not a fault: nothing is retried. */
export class BudgetExceeded extends Error {}

function positive(raw: string | undefined): number | null {
  const n = Number(raw);
  return raw && Number.isFinite(n) && n > 0 ? n : null;
}

/** The same per-million prices the Context Builder's readout uses; a USD cap without them cannot be enforced, so it fails closed. */
function aiPrices(env: Record<string, string | undefined>): { inUsd: number; outUsd: number } {
  const inUsd = Number(env.AI_COST_PER_MTOK_IN ?? env.PUBLIC_MODEL_PRICE_IN_PER_MTOK);
  const outUsd = Number(env.AI_COST_PER_MTOK_OUT ?? env.PUBLIC_MODEL_PRICE_OUT_PER_MTOK);
  if (!(inUsd >= 0) || !(outUsd >= 0)) {
    throw new Error("ACCOUNT_DAILY_AI_BUDGET_USD needs AI_COST_PER_MTOK_IN and AI_COST_PER_MTOK_OUT (or the PUBLIC_MODEL_PRICE_* pair)");
  }
  return { inUsd, outUsd };
}

export const costUsd = (tokensIn: number, tokensOut: number, prices: { inUsd: number; outUsd: number }) =>
  tokensIn / 1_000_000 * prices.inUsd + tokensOut / 1_000_000 * prices.outUsd;

interface Allowance {
  /** USD left. */
  aiUsd: number;
  prices: { inUsd: number; outUsd: number };
  /** Work outside a run writes no step rows, so what it spends is tallied in memory instead. */
  tally: { user: TenantId; day: string } | null;
}

const store = new AsyncLocalStorage<Allowance>();
// One process's own record of request-time spend in USD (a deepen click, a chat turn), per account and UTC day.
const requestSpend = new Map<string, number>();
const spendKey = (user: TenantId, day: string) => `${user}:${day}`;

/** What `user` already spent today according to the database: the runs' step ledger (tokens) and the speech attempts (USD). */
async function spentFromLedger(user: TenantId): Promise<{ tokensIn: number; tokensOut: number; speechUsd: number }> {
  const [row] = await withPipelineUser(user, (tx) => tx.execute<{ tin: string; tout: string; speech: string }>(sql`
    with today as (select date_trunc('day', now() at time zone 'utc') at time zone 'utc' as start)
    select coalesce(sum(tokens_in), 0) as tin, coalesce(sum(tokens_out), 0) as tout,
      (select coalesce(sum(estimated_cost_usd), 0) from public.audio_provider_attempts
        where user_id = ${user}::uuid and started_at >= (select start from today)) as speech
    from public.pipeline_run_steps
    where user_id = ${user}::uuid and started_at >= (select start from today)`));
  return { tokensIn: Number(row?.tin ?? 0), tokensOut: Number(row?.tout ?? 0), speechUsd: Number(row?.speech ?? 0) };
}

/** What the work is: a `run` is measured by its step rows, a `request` leaves none, so its spend is tallied in memory. */
export type SpendKind = "run" | "request";

/** Throws `BudgetExceeded` when `user` has nothing left today; resolves to what is left otherwise (null = not capped). */
async function allowanceFor(user: TenantId, kind: SpendKind, env: Record<string, string | undefined>): Promise<Allowance | null> {
  if (isOwnerAccount(user)) return null;
  const limit = positive(env.ACCOUNT_DAILY_AI_BUDGET_USD);
  if (limit === null) return null;
  const prices = aiPrices(env);
  const day = utcDay();
  const ledger = await spentFromLedger(user);
  const requests = requestSpend.get(spendKey(user, day)) ?? 0;
  const aiUsd = limit - costUsd(ledger.tokensIn, ledger.tokensOut, prices) - ledger.speechUsd - requests;
  if (aiUsd <= 0) throw new BudgetExceeded("the daily model budget is used up");
  return { aiUsd, prices, tally: kind === "run" ? null : { user, day } };
}

/** Whether `user` may start work today. Cheap enough for a route to ask before it answers "started". */
export async function assertAccountBudget(user: TenantId, env: Record<string, string | undefined> = process.env): Promise<void> {
  await allowanceFor(user, "request", env);
}

/**
 * Runs `work` under `user`'s allowance for the rest of the UTC day. Inside it, every model call is
 * charged (`chargeModelUsage`) and the first one past the allowance throws `BudgetExceeded`. The refusal comes before `work` starts, so a route can wrap a
 * whole stream in it and still answer 429. `kind`: see `SpendKind`.
 */
export async function withAccountBudget<T>(
  user: TenantId, kind: SpendKind, work: () => Promise<T>, env: Record<string, string | undefined> = process.env,
): Promise<T> {
  const allowance = await allowanceFor(user, kind, env);
  return allowance ? store.run(allowance, work) : work();
}

/** Before a model call: throws once the allowance in force is spent. A no-op outside `withAccountBudget`. */
export function assertModelBudget(): void {
  const a = store.getStore();
  if (a && a.aiUsd <= 0) throw new BudgetExceeded("the daily model budget is used up");
}

/** After a model call: takes its cost off the allowance. */
export function chargeModelUsage(tokensIn: number, tokensOut: number): void {
  const a = store.getStore();
  if (!a) return;
  const cost = costUsd(tokensIn, tokensOut, a.prices);
  a.aiUsd -= cost;
  if (!a.tally) return;
  const key = spendKey(a.tally.user, a.tally.day);
  requestSpend.set(key, (requestSpend.get(key) ?? 0) + cost);
}

/** Test seam: forget the in-memory request tally. */
export function resetRequestSpend(): void {
  requestSpend.clear();
}
