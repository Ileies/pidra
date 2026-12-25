// The harvest document, as finalizeRun stores it in context_builder_runs.document (called by
// phases/finalize.ts). The database row is its only copy: nothing is written to disk.
import type { SynthesisResult } from "../pipeline/synthesize";

/** Shape stored in context_builder_runs.document. `fullContext` must hold the `# 1.`-`# 5.` sections. */
export interface ContextDocument {
  generatedAt: string;
  date: string;
  contacts: string;
  tasks: string;
  keep: string;
  github: string;
  fullContext: string;
}

export function buildDocument(result: SynthesisResult, date: string): ContextDocument {
  return {
    generatedAt: new Date().toISOString(),
    date,
    contacts: result.contacts,
    tasks: result.tasks,
    keep: result.keep,
    github: result.github,
    fullContext: result.fullContext,
  };
}
