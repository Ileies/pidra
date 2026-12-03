// Pre-0004 normalization of production constraint names. 0004 drops constraints by the names the legacy
// fixture has; the live database carries the same structures under older names, sometimes duplicated.
import type { SQL } from "bun";

type Spec = Readonly<{ table: string; name: string; cols: readonly string[]; ref?: string; onDelete?: "a" | "c" | "n" }>;
/** Every constraint 0004 drops by name, described by structure: unique (no `ref`) or single-column foreign key. */
const SPECS: readonly Spec[] = [
  { table: "daily_reports", name: "daily_reports_report_date_key", cols: ["report_date"] },
  { table: "raw_items", name: "raw_items_message_id_key", cols: ["message_id"] },
  { table: "contacts", name: "contacts_identifier_key", cols: ["identifier"] },
  { table: "chat_messages", name: "chat_messages_conversation_id_chat_conversations_id_fkey", cols: ["conversation_id"], ref: "chat_conversations", onDelete: "c" },
  { table: "context_builder_indexed_items", name: "context_builder_indexed_items_W92qjJbRkJOb_fkey", cols: ["run_id"], ref: "context_builder_runs", onDelete: "a" },
  { table: "extractions", name: "extractions_raw_item_id_raw_items_id_fkey", cols: ["raw_item_id"], ref: "raw_items", onDelete: "a" },
  { table: "feedback_events", name: "feedback_events_extraction_id_extractions_id_fkey", cols: ["extraction_id"], ref: "extractions", onDelete: "a" },
  { table: "note_loads", name: "note_loads_note_id_notes_id_fkey", cols: ["note_id"], ref: "notes", onDelete: "c" },
  { table: "note_revisions", name: "note_revisions_note_id_notes_id_fkey", cols: ["note_id"], ref: "notes", onDelete: "c" },
  { table: "note_revisions", name: "note_revisions_skill_execution_id_skill_executions_id_fkey", cols: ["skill_execution_id"], ref: "skill_executions", onDelete: "n" },
  { table: "note_revisions", name: "note_revisions_conversation_id_chat_conversations_id_fkey", cols: ["conversation_id"], ref: "chat_conversations", onDelete: "n" },
  { table: "pipeline_run_steps", name: "pipeline_run_steps_run_id_pipeline_runs_id_fkey", cols: ["run_id"], ref: "pipeline_runs", onDelete: "c" },
  { table: "question_events", name: "question_events_question_id_questions_id_fkey", cols: ["question_id"], ref: "questions", onDelete: "c" },
  { table: "report_actions", name: "report_actions_skill_execution_id_skill_executions_id_fkey", cols: ["skill_execution_id"], ref: "skill_executions", onDelete: "n" },
  { table: "run_candidates", name: "run_candidates_run_id_pipeline_runs_id_fkey", cols: ["run_id"], ref: "pipeline_runs", onDelete: "c" },
];

export interface NormalizeResult { renamed: number; droppedDuplicates: number }
export class NormalizeError extends Error {}

/** Finds each spec'd constraint by structure. A name match is kept; otherwise the first structural match is
 * renamed to the expected name; further structural duplicates are dropped (0004 replaces them all with one
 * owner-scoped key). A spec with no structural match is an error: 0004 could not have dropped it either. */
export async function normalizeProductionConstraints(tx: SQL, log: (line: string) => void): Promise<NormalizeResult> {
  const out: NormalizeResult = { renamed: 0, droppedDuplicates: 0 };
  for (const s of SPECS) {
    const kind = s.ref ? "f" : "u";
    const rows = await tx.unsafe(`SELECT c.conname AS name FROM pg_catalog.pg_constraint c
      WHERE c.conrelid = 'public.${s.table}'::regclass AND c.contype = '${kind}'
        AND ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(attnum, ord)
                  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum ORDER BY k.ord) = ARRAY[${s.cols.map((c) => `'${c}'`).join(",")}]::text[]
        ${s.ref ? `AND c.confrelid = 'public.${s.ref}'::regclass AND c.confdeltype = '${s.onDelete}'` : ""}
      ORDER BY (c.conname = '${s.name}') DESC, c.conname`);
    if (rows.length === 0) throw new NormalizeError(`Expected constraint ${s.name} has no structural match on ${s.table}`);
    const [keep, ...duplicates] = rows.map((r) => r.name as string);
    if (keep !== s.name) {
      await tx.unsafe(`ALTER TABLE public."${s.table}" RENAME CONSTRAINT "${keep}" TO "${s.name}"`);
      log(`  renamed ${s.table}.${keep} -> ${s.name}`);
      out.renamed++;
    }
    for (const d of duplicates) {
      await tx.unsafe(`ALTER TABLE public."${s.table}" DROP CONSTRAINT "${d}"`);
      log(`  dropped duplicate ${s.table}.${d}`);
      out.droppedDuplicates++;
    }
  }
  return out;
}
