// How one provider request is described to, and settled by, an account meter (`CallOptions.attemptMeter`).
// Types only; `ai/openai.ts` re-exports them.

export interface ModelAttempt {
  operation: "extraction" | "synthesis" | "conversation";
  model: string;
  /** "default" is the standard tier, requested only through a call's `standardFallback` or `standardWhenSilent`. */
  requestedTier: "flex" | "default";
}

/** Only provider-reported metadata. Missing values are unknown, not zero; includes incomplete replies. */
export interface ModelAttemptUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  reportedTier: string | null;
}

export type ModelAttemptMeter = <T>(
  attempt: ModelAttempt,
  send: () => Promise<{ result: T; usage: ModelAttemptUsage }>,
) => Promise<T>;
