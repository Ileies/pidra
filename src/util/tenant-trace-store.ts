// The trace writer carries a checked ID, not a held transaction. Every span write commits separately.
import { and, eq } from "drizzle-orm";
import { pipelineRunSteps } from "../db/schema";
import { type TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import type { TraceWriter } from "./trace";

export function tenantTraceWriter(user: TenantId): TraceWriter {
  return {
    insert: (row) => withPipelineUser(user, (tx) => tx.insert(pipelineRunSteps).values({ ...row, userId: user })),
    update: (id, values) => withPipelineUser(user, (tx) => tx.update(pipelineRunSteps).set(values)
      .where(and(eq(pipelineRunSteps.userId, user), eq(pipelineRunSteps.id, id)))),
  };
}
