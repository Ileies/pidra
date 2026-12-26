// The backoff retry around one model request (`withFlexRetry`) and its metered variant, split out of
// `openai.ts`, which builds them with the SDK's error classification (only that file may import the
// package, `scripts/check-openai-rules.ts`) and re-exports `withFlexRetry`.
import { MODEL_TIMEOUT_ATTEMPTS, MODEL_TIMEOUT_MS, ModelTimeout } from "./model-timeout";
import { retry } from "../util/retry";
import { recordFlexRetry } from "../util/trace";

// Flex 429 means "no flex capacity right now", not a failure; 5xx and connection resets are
// retried the same way (a several-hundred-item run hits them).
const FLEX_RETRY_DELAYS_MS = [2000, 8000, 20000];

class UnretryableTrackedError extends Error {
  constructor(cause: unknown) { super("Tracked provider attempt did not complete", { cause }); }
}

type ProviderRequest = <T>(send: () => PromiseLike<T>) => Promise<T>;

export interface ErrorKinds {
  /** The deadline passed. */
  isTimeout(err: unknown): boolean;
  /** Worth another request after a backoff: a timeout, connection error, 408, 409, 429 or 5xx. */
  isRetryable(err: unknown): boolean;
}

export function makeFlexRetry({ isTimeout, isRetryable }: ErrorKinds) {
  /**
   * The one retry around a model request. A timeout gets fewer tries than the quick failures and ends in
   * `ModelTimeout`, which `withRetry` does not restart a step for. `timeoutAttempts` is how many
   * silent requests are sent before giving up; a call with a standard-tier fallback passes 1.
   */
  async function withFlexRetry<T>(fn: () => Promise<T>, timeoutAttempts = MODEL_TIMEOUT_ATTEMPTS): Promise<T> {
    let timeouts = 0;
    try {
      return await retry(fn, {
        attempts: FLEX_RETRY_DELAYS_MS.length + 1,
        delay: FLEX_RETRY_DELAYS_MS,
        shouldRetry: (err) => isTimeout(err) ? ++timeouts < timeoutAttempts : isRetryable(err),
        onRetry: (err) => {
          recordFlexRetry();
          if (isTimeout(err)) console.warn(`[OpenAI] No answer within ${MODEL_TIMEOUT_MS / 60_000} minutes, asking again`);
        },
      });
    } catch (err) {
      throw isTimeout(err) ? new ModelTimeout(err, timeoutAttempts) : err;
    }
  }

  /** Only the exact retryable SDK request error, rethrown after accounting, can start another attempt.
   * Errors from preflight, processing or settlement must not start another paid request. */
  async function withTrackedFlexRetry<T, Sent>(
    around: (send: () => Promise<Sent>) => Promise<T>,
    sendOne: (request: ProviderRequest) => Promise<Sent>,
    timeoutAttempts?: number,
  ): Promise<T> {
    try {
      return await withFlexRetry(async () => {
        let providerError: unknown;
        let sent = false, succeeded = false, closed = false;
        const request: ProviderRequest = async (send) => {
          try { return await send(); }
          catch (error) {
            if (error && typeof error === "object" && isRetryable(error)) providerError = error;
            throw error;
          }
        };
        const send = async () => {
          if (sent || closed) throw new Error("A tracked provider attempt can send only once");
          sent = true;
          const value = await sendOne(request);
          succeeded = true;
          return value;
        };
        try {
          const result = await around(send);
          if (!succeeded) throw new Error("Tracker did not await a successful provider attempt");
          return result;
        } catch (error) {
          if (providerError !== undefined && error === providerError) throw error;
          throw new UnretryableTrackedError(error);
        } finally { closed = true; }
      }, timeoutAttempts);
    } catch (error) {
      if (error instanceof UnretryableTrackedError) throw error.cause;
      throw error;
    }
  }

  return { withFlexRetry, withTrackedFlexRetry };
}
