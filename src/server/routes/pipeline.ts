import { and, eq, gt, sql } from "drizzle-orm";
import { Hono } from "hono";
import { deepen } from "../../ai/deepen";
import { pipelineRuns } from "../../db";
import { withPipelineUser } from "../../db/tenant";
import { runPipeline } from "../../pipeline/run";
import { BLOCKING_RUN_HOURS } from "../../pipeline/stale-runs";
import { HttpError } from "../../util/errors";
import { isUuid } from "../../util/ids";
import { assertAccountBudget, withAccountBudget } from "../../usage/account-budget";
import { utcDay } from "../../util/time";
import { bridgeUser } from "../account";
import { bodyOf } from "../http";

export const pipeline = new Hono();

pipeline.post("/api/pipeline/run", async (c) => {
  const user = bridgeUser(c);
  const [active] = await withPipelineUser(user, (tx) => tx
    .select({ id: pipelineRuns.id })
    .from(pipelineRuns)
    .where(and(eq(pipelineRuns.userId, user), eq(pipelineRuns.status, "running"), gt(pipelineRuns.startedAt, sql`now() - make_interval(hours => ${BLOCKING_RUN_HOURS})`)))
    .limit(1));
  if (active) throw new HttpError("A pipeline run is already in progress", 409);
  // Asked here so the reader gets a 429 instead of "started" for a run that would stop at once.
  await assertAccountBudget(user);

  const date = utcDay();
  runPipeline(user, date).catch(console.error);
  return c.json({ status: "started", date });
});

pipeline.post("/api/deepen", async (c) => {
  const { ids } = await bodyOf<{ ids: string[] }>(c);
  const valid = (ids ?? []).filter(isUuid).slice(0, 10);
  if (valid.length === 0) return c.json({ error: "No valid IDs" }, 400);
  const user = bridgeUser(c);
  return c.json({ text: await withAccountBudget(user, "request", () => deepen(user, valid)) });
});
