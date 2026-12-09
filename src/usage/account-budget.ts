// Per-account daily caps on the shared spend: model cost and Brave searches. The owner is never
// capped (it is their own bill); every other account is. A cap is read from the environment, so a
// deployment without one behaves as before. The platform quota in `brave_daily_usage` stays the hard,
// database-enforced backstop; this layer keeps one account from spending the others' share of it.
import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import { isOwnerAccount } from "../db/owner";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";
import { utcDay } from "../util/time";

/** An account has used its share for the UTC day. A `BudgetExceeded` is a skip, not a fault: nothing is retried. */
export class BudgetExceeded extends Error {}

/** Brave calls one account may make per UTC day; the default is one full run's worth (`SEARCH_BUDGET` in `src/news/config.ts`). */
export const DEFAULT_ACCOUNT_BRAVE_CALLS = 30;

export interface AccountLimits {
  /** USD of model spend per UTC day; null = no cap. */
  aiUsd: number | null;
  braveCalls: number;
}

function positive(raw: string | undefined): number | null {
  const n = Number(raw);
  return raw && Number.isFinite(n) && n > 0 ? n : null;
}

/** `ACCOUNT_DAILY_AI_BUDGET_USD` (unset = no cap) and `ACCOUNT_DAILY_BRAVE_CALLS` (default 30). */
export function accountLimits(env: Record<string, string | undefined> = process.env): AccountLimits {
  return { aiUsd: positive(env.ACCOUNT_DAILY_AI_BUDGET_USD), braveCalls: positive(env.ACCOUNT_DAILY_BRAVE_CALLS) ?? DEFAULT_ACCOUNT_BRAVE_CALLS };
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
  /** USD left, or null for no cap. */
  aiUsd: number | null;
  braveCalls: number;
  prices: { inUsd: number; outUsd: number } | null;
  /** Work outside a run writes no step rows, so what it spends is tallied in memory instead. */
  tally: { user: TenantId; day: string } | null;
}

const store = new AsyncLocalStorage<Allowance>();
// One process's own record of request-time spend (a deepen click, a chat search), per account and UTC day.
const requestSpend = new Map<string, { aiUsd: number; braveCalls: number }>();
const spendKey = (user: TenantId, day: string) => `${user}:${day}`;

/** What `user`'s runs today already spent, from the step ledger: model tokens and Brave calls. */
async function spentFromRuns(user: TenantId): Promise<{ tokensIn: number; tokensOut: number; braveCalls: number }> {
  const [row] = await withPipelineUser(user, (tx) => tx.execute<{ tin: string; tout: string; calls: string }>(sql`
    select coalesce(sum(tokens_in), 0) as tin, coalesce(sum(tokens_out), 0) as tout, coalesce(sum(search_calls), 0) as calls
    from public.pipeline_run_steps
    where user_id = ${user}::uuid and started_at >= (date_trunc('day', now() at time zone 'utc') at time zone 'utc')`));
  return { tokensIn: Number(row?.tin ?? 0), tokensOut: Number(row?.tout ?? 0), braveCalls: Number(row?.calls ?? 0) };
}

/** Throws `BudgetExceeded` when `user` has nothing left today; resolves to what is left otherwise (null for the owner). */
async function allowanceFor(user: TenantId, env: Record<string, string | undefined>): Promise<Allowance | null> {
  if (isOwnerAccount(user)) return null;
  const limits = accountLimits(env);
  const prices = limits.aiUsd === null ? null : aiPrices(env);
  const day = utcDay();
  const runs = await spentFromRuns(user);
  const requests = requestSpend.get(spendKey(user, day)) ?? { aiUsd: 0, braveCalls: 0 };
  const braveCalls = limits.braveCalls - runs.braveCalls - requests.braveCalls;
  const aiUsd = limits.aiUsd === null ? null : limits.aiUsd - costUsd(runs.tokensIn, runs.tokensOut, prices!) - requests.aiUsd;
  if (braveCalls <= 0) throw new BudgetExceeded("the daily Brave search allowance is used up");
  if (aiUsd !== null && aiUsd <= 0) throw new BudgetExceeded("the daily model budget is used up");
  return { aiUsd, braveCalls, prices, tally: { user, day } };
}

/** Whether `user` may start work today. Cheap enough for a route to ask before it answers "started". */
export async function assertAccountBudget(user: TenantId, env: Record<string, string | undefined> = process.env): Promise<void> {
  await allowanceFor(user, env);
}

/**
 * Runs `work` under `user`'s allowance for the rest of the UTC day. Inside it, every model call and
 * Brave search is charged (`chargeModelUsage`, `reserveBraveCall`) and the first one past the
 * allowance throws `BudgetExceeded`. `kind: "request"` also tallies the spend in memory, for work
 * that leaves no step rows; a run is measured by its steps, so it must not be counted twice.
 */
export async function withAccountBudget<T>(
  user: TenantId, kind: "run" | "request", work: () => Promise<T>, env: Record<string, string | undefined> = process.env,
): Promise<T> {
  const allowance = await allowanceFor(user, env);
  if (!allowance) return work();
  return store.run(kind === "request" ? allowance : { ...allowance, tally: null }, work);
}

/** Before a model call: throws once the allowance in force is spent. A no-op outside `withAccountBudget`. */
export function assertModelBudget(): void {
  const a = store.getStore();
  if (a && a.aiUsd !== null && a.aiUsd <= 0) throw new BudgetExceeded("the daily model budget is used up");
}

/** After a model call: takes its cost off the allowance. */
export function chargeModelUsage(tokensIn: number, tokensOut: number): void {
  const a = store.getStore();
  if (!a || a.aiUsd === null || !a.prices) return;
  const cost = costUsd(tokensIn, tokensOut, a.prices);
  a.aiUsd -= cost;
  addRequestSpend(a, { aiUsd: cost, braveCalls: 0 });
}

function addRequestSpend(a: Allowance, add: { aiUsd: number; braveCalls: number }): void {
  if (!a.tally) return;
  const key = spendKey(a.tally.user, a.tally.day);
  const so_far = requestSpend.get(key) ?? { aiUsd: 0, braveCalls: 0 };
  requestSpend.set(key, { aiUsd: so_far.aiUsd + add.aiUsd, braveCalls: so_far.braveCalls + add.braveCalls });
}

/** Before every Brave request, retries included: takes one call off the allowance or throws. A no-op outside `withAccountBudget`. */
export function reserveBraveCall(): void {
  const a = store.getStore();
  if (!a) return;
  if (a.braveCalls <= 0) throw new BudgetExceeded("the daily Brave search allowance is used up");
  a.braveCalls -= 1;
  addRequestSpend(a, { aiUsd: 0, braveCalls: 1 });
}

/** Test seam: forget the in-memory request tally. */
export function resetRequestSpend(): void {
  requestSpend.clear();
}
