// Per-account daily limits of the account's package (`packages.ts`): what it may spend on the shared model bill
// and how many assistant messages it may send. The owner is never limited (it is their own bill). Web searches
// are not shared: each account pays for them with its own key (`src/search/account-key.ts`).
import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq, lt, or, sql } from "drizzle-orm";
import { userSettings } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";
import { utcDay } from "../util/time";
import { loadPackage, notIncluded } from "./entitlements";
import type { Package } from "./packages";

/** An account has used its share for the UTC day. A `BudgetExceeded` is a skip, not a fault: nothing is retried. */
export class BudgetExceeded extends Error {}

/** USD per million tokens on the flex tier, which every call uses (developers.openai.com/api/docs/pricing, 2026-12-25). Cached input is cheaper still, so a cap errs on the strict side. */
const FLEX_PRICES: Record<string, { inUsd: number; outUsd: number }> = { "gpt-6-luna": { inUsd: 0.05, outUsd: 0.25 } };

/**
 * What a token costs against a cap: `AI_COST_PER_MTOK_IN` / `_OUT` when set, else the flex price of the
 * dearer configured model. The dashboard's `PUBLIC_MODEL_PRICE_*` are display values and not read. A model
 * without a known price fails closed: a cap that cannot be computed must not read as "no cap".
 */
function aiPrices(env: Record<string, string | undefined>): { inUsd: number; outUsd: number } {
  if (env.AI_COST_PER_MTOK_IN || env.AI_COST_PER_MTOK_OUT) {
    const inUsd = Number(env.AI_COST_PER_MTOK_IN || NaN), outUsd = Number(env.AI_COST_PER_MTOK_OUT || NaN);
    if (!(inUsd >= 0) || !(outUsd >= 0)) throw new Error("AI_COST_PER_MTOK_IN and AI_COST_PER_MTOK_OUT must both be set to a price");
    return { inUsd, outUsd };
  }
  const prices = [env.OPENAI_MODEL_EXTRACTION, env.OPENAI_MODEL_SYNTHESIS].map((name) => {
    const price = FLEX_PRICES[name || "gpt-6-luna"];
    if (!price) throw new Error(`no price is known for ${name}: set AI_COST_PER_MTOK_IN and AI_COST_PER_MTOK_OUT`);
    return price;
  });
  return { inUsd: Math.max(...prices.map((p) => p.inUsd)), outUsd: Math.max(...prices.map((p) => p.outUsd)) };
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
async function allowanceFor(user: TenantId, { dailyUsd }: Package, kind: SpendKind, env: Record<string, string | undefined>): Promise<Allowance | null> {
  if (dailyUsd === null) return null;
  const prices = aiPrices(env);
  const day = utcDay();
  const ledger = await spentFromLedger(user);
  const requests = requestSpend.get(spendKey(user, day)) ?? 0;
  const aiUsd = dailyUsd - costUsd(ledger.tokensIn, ledger.tokensOut, prices) - ledger.speechUsd - requests;
  if (aiUsd <= 0) throw new BudgetExceeded("the daily model budget is used up");
  return { aiUsd, prices, tally: kind === "run" ? null : { user, day } };
}

/** Whether `user` may start work today. Cheap enough for a route to ask before it answers "started". */
export async function assertAccountBudget(user: TenantId, env: Record<string, string | undefined> = process.env): Promise<void> {
  await allowanceFor(user, await loadPackage(user), "request", env);
}

const messagesUsedUp = (limit: number) => new BudgetExceeded(`the daily limit of ${limit} assistant messages is reached`);

/** `assertAccountBudget` for an assistant turn: also the package's assistant and today's messages. Takes none of them. */
export async function assertAgentTurn(user: TenantId, env: Record<string, string | undefined> = process.env): Promise<void> {
  const pkg = await loadPackage(user);
  if (pkg.agentMessages === 0) throw notIncluded("assistant");
  await allowanceFor(user, pkg, "request", env);
  if (pkg.agentMessages === null) return;
  const [row] = await withPipelineUser(user, (tx) => tx.select({ used: userSettings.agentMessages }).from(userSettings)
    .where(and(eq(userSettings.userId, user), eq(userSettings.agentMessagesDay, utcDay()))));
  if ((row?.used ?? 0) >= pkg.agentMessages) throw messagesUsedUp(pkg.agentMessages);
}

/** Takes one of today's messages. Atomic across processes and tabs; a turn that fails later has still used it. */
async function reserveAgentMessage(user: TenantId, limit: number): Promise<void> {
  const day = utcDay();
  const otherDay = sql`${userSettings.agentMessagesDay} IS DISTINCT FROM ${day}::date`;
  const taken = await withPipelineUser(user, (tx) => tx.insert(userSettings)
    .values({ userId: user, agentMessagesDay: day, agentMessages: 1 })
    .onConflictDoUpdate({
      target: userSettings.userId,
      set: { agentMessagesDay: day, agentMessages: sql`CASE WHEN ${otherDay} THEN 1 ELSE ${userSettings.agentMessages} + 1 END` },
      setWhere: or(otherDay, lt(userSettings.agentMessages, limit)),
    })
    .returning({ user: userSettings.userId }));
  if (taken.length === 0) throw messagesUsedUp(limit);
}

/**
 * Runs one assistant turn of `user` under its allowance and takes one of its daily messages. Refuses before
 * `work` starts: a 403 when the package has no assistant, `BudgetExceeded` when the money or the messages are used up.
 */
export async function withAgentTurn<T>(user: TenantId, work: () => Promise<T>, env: Record<string, string | undefined> = process.env): Promise<T> {
  const pkg = await loadPackage(user);
  if (pkg.agentMessages === 0) throw notIncluded("assistant");
  const allowance = await allowanceFor(user, pkg, "request", env);
  if (pkg.agentMessages !== null) await reserveAgentMessage(user, pkg.agentMessages);
  return allowance ? store.run(allowance, work) : work();
}

/**
 * Runs `work` under `user`'s allowance for the rest of the UTC day. Inside it, every model call is
 * charged (`chargeModelUsage`) and the first one past the allowance throws `BudgetExceeded`. The refusal comes before `work` starts, so a route can wrap a
 * whole stream in it and still answer 429. `kind`: see `SpendKind`.
 */
export async function withAccountBudget<T>(
  user: TenantId, kind: SpendKind, work: () => Promise<T>, env: Record<string, string | undefined> = process.env,
): Promise<T> {
  const allowance = await allowanceFor(user, await loadPackage(user), kind, env);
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
