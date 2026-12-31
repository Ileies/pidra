import { Hono } from "hono";
import { deepen } from "../../ai/deepen";
import { isUuid } from "../../util/ids";
import { withAccountBudget } from "../../usage/account-budget";
import { meterModelUsage } from "../../usage/model-usage";
import { bridgeUser } from "../account";
import { bodyOf } from "../http";

/** Request-time work on a finished briefing. No route starts a pipeline run: only the scheduled job does. */
export const pipeline = new Hono();

pipeline.post("/api/deepen", async (c) => {
  const { ids } = await bodyOf<{ ids: string[] }>(c);
  const valid = (ids ?? []).filter(isUuid).slice(0, 10);
  if (valid.length === 0) return c.json({ error: "No valid IDs" }, 400);
  const user = bridgeUser(c);
  return c.json({ text: await withAccountBudget(user, () => meterModelUsage(user, "deepen", () => deepen(user, valid))) });
});
