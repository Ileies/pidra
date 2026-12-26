// The time limit for one model request, the fetch that enforces it and the error that reports it. Free
// of the OpenAI client, so `pipeline/withRetry.ts` can recognise the error without needing an API key.

/** One request, response body included. The flex tier can take well over five minutes for a long answer. */
export const MODEL_TIMEOUT_MS = 15 * 60_000;

// Bun ends a silent fetch after about 6 minutes, less than a long flex answer takes, so its limit is off
// and the signal is the only deadline. It covers the body too, which the SDK's own `timeout` does not.
export const fetchWithDeadline = (url: string | URL | Request, init?: RequestInit) => {
  const deadline = AbortSignal.timeout(MODEL_TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  return fetch(url, { ...init, signal, timeout: false } as RequestInit);
};

/** Requests sent before a silent model is given up on. Low, because each one can cost the full limit. */
export const MODEL_TIMEOUT_ATTEMPTS = 2;

/** The standard-tier request a call falls back to: it is not queued like flex, so it gets a shorter limit. */
export const STANDARD_FALLBACK_TIMEOUT_MS = 10 * 60_000;

/** Thrown by `withFlexRetry` after its timeout retries are used up: callers must not start over. */
export class ModelTimeout extends Error {
  constructor(cause: unknown, attempts = MODEL_TIMEOUT_ATTEMPTS) {
    super(`The model did not answer within ${MODEL_TIMEOUT_MS / 60_000} minutes, ${attempts} time${attempts === 1 ? "" : "s"} in a row`, { cause });
    this.name = "ModelTimeout";
  }
}
