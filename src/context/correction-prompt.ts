import type { ActiveCorrection } from "./corrections";

/**
 * The shape handed to the daily synthesis prompts. The superseded text travels with the
 * correction on purpose: the model needs to see the wrong statement to recognise which part of
 * `long_term_context` it is being told to disregard.
 */
export function formatForPrompt(corrections: ActiveCorrection[]) {
  return corrections.map((c) => ({
    about: `${c.targetKind}:${c.targetKey}`,
    operation: c.operation,
    correct: c.statement,
    incorrect: c.supersedesText || null,
  }));
}
