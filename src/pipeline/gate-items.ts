// Phase 3 glue around `gate.ts`: `gateExtractions` computes a verdict per extraction (trust and
// corroboration inputs), `persistGate` writes the gate_* and synthesis_* columns of `extractions`.
// Called by `phase3-context.ts`.
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { sql } from "drizzle-orm";
import type { ExtractionWithSource } from "./gate-selection";
import { handoffForOrder } from "./section1-handoff";

export { gateExtractions, type ExtractionWithSource, type TodaysExtraction } from "./gate-selection";

const PERSIST_CHUNK = 500;

/**
 * Writes the gate's verdict back onto every extraction of the run, so `/[date]/triage` can say
 * why an item is missing from the briefing instead of only that it is.
 *
 * `effective_relevance` is overwritten on purpose: Phase 2 seeds the column with the raw
 * relevance score as a placeholder, and the number the gate actually compared is this one -
 * trust-weighted and corroborated. Phase 6 reads the column afterwards for the source scores,
 * which means its relevance fallback now matches the real bar rather than approximating it.
 *
 * The phase is wrapped in `withRetry`, so this has to be idempotent, and it is - every attempt
 * writes the same verdict over the same id. One `UPDATE ... FROM (VALUES ...)` per chunk.
 */
export async function persistGate(user: TenantId, items: ExtractionWithSource[], newsletterOrder: Map<string, number>): Promise<void> {
  for (let start = 0; start < items.length; start += PERSIST_CHUNK) {
    const rows = items.slice(start, start + PERSIST_CHUNK).map((item) => {
      const order = newsletterOrder.get(item.extraction.id) ?? null;
      return sql`(${item.extraction.id}::uuid, ${item.gate.effectiveRelevance}::real, ${item.gate.passed}::boolean, ${item.gate.reason}::text, ${item.gate.detail}::jsonb, ${order}::integer, ${handoffForOrder(order)}::text)`;
    });
    await withPipelineUser(user, (tx) => tx.execute(sql`
      UPDATE extractions AS e SET
        effective_relevance = v.effective_relevance,
        gate_passed = v.gate_passed,
        gate_reason = v.gate_reason,
        gate_detail = v.gate_detail,
        synthesis_order = v.synthesis_order,
        synthesis_handoff = v.synthesis_handoff
      FROM (VALUES ${sql.join(rows, sql`, `)}) AS v(id, effective_relevance, gate_passed, gate_reason, gate_detail, synthesis_order, synthesis_handoff)
      WHERE e.id = v.id AND e.user_id = ${user}::uuid
    `));
  }
}
