import { and, eq, gt, sql } from "drizzle-orm";
import { Hono } from "hono";
import { deepen } from "../../ai/deepen";
import { pipelineRuns } from "../../db/schema";
import { ownerUserId } from "../../db/owner";
import { withPipelineUser } from "../../db/tenant";
import { runPipeline } from "../../pipeline/run";
import { BLOCKING_RUN_HOURS } from "../../pipeline/stale-runs";
import { HttpError } from "../../util/errors";
import { isUuid } from "../../util/ids";
import { utcDay } from "../../util/time";
import { bodyOf } from "../http";

export const pipeline = new Hono();

// The loopback bridge carries no account identity, so both routes act for the single owner.
pipeline.post("/api/pipeline/run", async (c) => {
  const user = ownerUserId();
  const [active] = await withPipelineUser(user, (tx) => tx
    .select({ id: pipelineRuns.id })
    .from(pipelineRuns)
    .where(and(
      eq(pipelineRuns.userId, user),
      eq(pipelineRuns.status, "running"),
      gt(pipelineRuns.startedAt, sql`now() - make_interval(hours => ${BLOCKING_RUN_HOURS})`),
    ))
    .limit(1));
  if (active) throw new HttpError("A pipeline run is already in progress", 409);

  const date = utcDay();
  runPipeline(date).catch(console.error);
  return c.json({ status: "started", date });
});

pipeline.post("/api/deepen", async (c) => {
  const { ids } = await bodyOf<{ ids: string[] }>(c);
  const valid = (ids ?? []).filter(isUuid).slice(0, 10);
  if (valid.length === 0) return c.json({ error: "No valid IDs" }, 400);
  return c.json({ text: await deepen(ownerUserId(), valid) });
});
