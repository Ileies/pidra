import OpenAI, { APIConnectionError, APIConnectionTimeoutError } from "openai";
import type { ReasoningEffort } from "openai/resources/shared";
import type {
  FunctionTool,
  Response as ModelResponse,
  ResponseCreateParamsNonStreaming,
  ResponseInput,
  ResponseInputItem,
} from "openai/resources/responses/responses";
import type { ModelAttempt, ModelAttemptMeter, ModelAttemptUsage } from "./model-attempt";
import { fetchWithDeadline, MODEL_TIMEOUT_ATTEMPTS, MODEL_TIMEOUT_MS, ModelTimeout } from "./model-timeout";
import { EXTRACTION_MODEL, SYNTHESIS_MODEL } from "./models";
import { retry } from "../util/retry";
import { stripControlChars } from "../util/text";
import { recordAiCall, recordFlexRetry, recordUsage } from "../util/trace";
import { assertModelBudget, chargeModelUsage } from "../usage/account-budget";

/**
 * The single OpenAI client (CLAUDE.md "OpenAI API rules"): `extractJson` (strict-schema JSON),
 * `synthesize` (free text), `converse` (one tool-calling turn) and `speak` (TTS). Throws at import
 * when OPENAI_API_KEY is unset. Token usage is reported to util/trace.ts and the optional `onUsage`.
 */
if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set");

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
  timeout: MODEL_TIMEOUT_MS,
  // `withFlexRetry` is the only retry: the SDK's own would run inside it, uncounted.
  maxRetries: 0,
  fetch: fetchWithDeadline,
});

export { EXTRACTION_MODEL, SYNTHESIS_MODEL };

// Flex 429 means "no flex capacity right now", not a failure; 5xx and connection resets are
// retried the same way (a several-hundred-item run hits them).
const FLEX_RETRY_DELAYS_MS = [2000, 8000, 20000];

/** The deadline passed: the SDK's error before the response headers, the signal's own while reading the body. */
function isTimeout(err: unknown): boolean {
  return err instanceof APIConnectionTimeoutError || (err as { name?: string }).name === "TimeoutError";
}

function isRetryable(err: unknown): boolean {
  // By class: the SDK's connection errors carry no status, and their `name` is just "Error".
  if (isTimeout(err) || err instanceof APIConnectionError) return true;
  const status = (err as { status?: number }).status;
  return status === 408 || status === 409 || status === 429 || (status !== undefined && status >= 500);
}

/**
 * The one retry around a model request. A timeout gets fewer tries than the quick failures and ends in
 * `ModelTimeout`, which `withRetry` does not restart a step for.
 */
export async function withFlexRetry<T>(fn: () => Promise<T>): Promise<T> {
  let timeouts = 0;
  try {
    return await retry(fn, {
      attempts: FLEX_RETRY_DELAYS_MS.length + 1,
      delay: FLEX_RETRY_DELAYS_MS,
      shouldRetry: (err) => isTimeout(err) ? ++timeouts < MODEL_TIMEOUT_ATTEMPTS : isRetryable(err),
      onRetry: (err) => {
        recordFlexRetry();
        if (isTimeout(err)) console.warn(`[OpenAI] No answer within ${MODEL_TIMEOUT_MS / 60_000} minutes, asking again`);
      },
    });
  } catch (err) {
    throw isTimeout(err) ? new ModelTimeout(err) : err;
  }
}

class UnretryableTrackedError extends Error {
  constructor(cause: unknown) { super("Tracked provider attempt did not complete", { cause }); }
}

type ProviderRequest = <T>(send: () => PromiseLike<T>) => Promise<T>;

/** Only the exact retryable SDK request error, rethrown after accounting, can start another attempt.
 * Errors from preflight, processing or settlement must not start another paid request. */
async function withTrackedFlexRetry<T, Sent>(
  around: (send: () => Promise<Sent>) => Promise<T>,
  sendOne: (request: ProviderRequest) => Promise<Sent>,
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
    });
  } catch (error) {
    if (error instanceof UnretryableTrackedError) throw error.cause;
    throw error;
  }
}

export type { ModelAttempt, ModelAttemptMeter, ModelAttemptUsage };

/** What every Responses call lets its caller tune, and the usage callback they all share. */
export interface CallOptions {
  /** Synthesis accepts `0` to omit the API cap; omission keeps its default. */
  maxOutputTokens?: number;
  reasoningEffort?: ReasoningEffort;
  onUsage?: (tokensIn: number, tokensOut: number) => void;
  /** Scoped calls only: reserve before sending, settle before returning the opaque result. */
  attemptMeter?: ModelAttemptMeter;
}

/** Token counts for a run of calls: pass `tally.onUsage` as `onUsage` and read the totals after. */
export function usageTally() {
  const tally = {
    tokensIn: 0,
    tokensOut: 0,
    onUsage(tokensIn: number, tokensOut: number) {
      tally.tokensIn += tokensIn;
      tally.tokensOut += tokensOut;
    },
  };
  return tally;
}

/**
 * Every Responses call goes through here, so `store: false`, the flex tier, the retry and the
 * usage accounting cannot be forgotten by a new caller.
 */
async function callModel(
  operation: ModelAttempt["operation"],
  params: Omit<ResponseCreateParamsNonStreaming, "store" | "service_tier"> & { model: string },
  { onUsage, attemptMeter }: CallOptions,
) {
  assertModelBudget();
  const body = { ...params, store: false, service_tier: "flex" as const };
  const response = attemptMeter
    ? await withTrackedFlexRetry<ModelResponse, { result: ModelResponse; usage: ModelAttemptUsage }>(
      (send) => attemptMeter({ operation, model: body.model, requestedTier: body.service_tier }, send),
      async (request) => {
        // Every SDK request and explicit retry must go through the meter, even on incomplete JSON.
        const result = await request(() => openai.responses.create(body, { maxRetries: 0 }));
        const usage = {
          inputTokens: result.usage?.input_tokens ?? null,
          outputTokens: result.usage?.output_tokens ?? null,
          cachedInputTokens: result.usage?.input_tokens_details?.cached_tokens ?? null,
          reportedTier: result.service_tier ?? null,
        };
        return { result, usage };
      },
    )
    : await withFlexRetry(() => openai.responses.create(body));
  const tokensIn = response.usage?.input_tokens ?? 0;
  const tokensOut = response.usage?.output_tokens ?? 0;
  recordAiCall();
  recordUsage(tokensIn, tokensOut);
  chargeModelUsage(tokensIn, tokensOut);
  onUsage?.(tokensIn, tokensOut);
  return { response, tokensIn, tokensOut };
}

export interface ExtractOptions extends CallOptions {
  /**
   * Strict JSON schema for the response. Strongly preferred over free-form JSON: the model is
   * constrained to exactly these fields, which removes both field drift and the truncated-JSON
   * parse failures that plagued the local-model extraction path.
   */
  schema?: { name: string; schema: Record<string, unknown> };
}

/**
 * Low-effort JSON extraction on the extraction model. Returns the parsed object (cast, not validated).
 * Throws on an empty response or when the output is still `incomplete` after the retry with a 4x cap.
 * Default `maxOutputTokens` 2000, reasoning effort "low".
 */
export async function extractJson<T>(
  systemPrompt: string,
  userContent: string,
  opts: ExtractOptions = {},
): Promise<T> {
  const format = opts.schema
    ? { type: "json_schema" as const, name: opts.schema.name, strict: true, schema: opts.schema.schema }
    : { type: "json_object" as const };

  const input = `Return JSON only.\n\n${stripControlChars(userContent)}`;
  const baseCap = opts.maxOutputTokens ?? 2000;

  // Structured outputs does NOT enforce `maxItems`, so the model sporadically runs away on an array
  // and ends `incomplete`; an identical retry succeeds. Retry once with a 4x ceiling, which absorbs
  // a genuinely long answer and re-rolls a runaway.
  const caps = [baseCap, baseCap * 4];
  let lastReason = "unknown";

  for (const cap of caps) {
    const { response } = await callModel("extraction", {
      model: EXTRACTION_MODEL,
      reasoning: { effort: opts.reasoningEffort ?? "low" },
      instructions: systemPrompt,
      // json_object and json_schema both require the literal word "json" in the input.
      input,
      max_output_tokens: cap,
      text: { format },
    }, opts);

    // A truncated response can still be JSON-shaped, so check status before parsing.
    if (response.status === "incomplete") {
      lastReason = response.incomplete_details?.reason ?? "unknown";
      continue;
    }

    const content = response.output_text;
    if (!content) throw new Error("Empty response from OpenAI extraction");
    return JSON.parse(content) as T;
  }

  throw new Error(`OpenAI extraction incomplete after ${caps.length} attempts: ${lastReason}`);
}

/** Free-text synthesis (default effort "medium", 4096 tokens; `0` removes the cap). Does not retry on `incomplete`. */
export async function synthesize(
  systemPrompt: string,
  userContent: string,
  opts: CallOptions = {},
): Promise<{ text: string; tokensIn: number; tokensOut: number }> {
  const { response, tokensIn, tokensOut } = await callModel("synthesis", {
    model: SYNTHESIS_MODEL,
    reasoning: { effort: opts.reasoningEffort ?? "medium" },
    instructions: systemPrompt,
    input: stripControlChars(userContent),
    ...(opts.maxOutputTokens === 0 ? {} : { max_output_tokens: opts.maxOutputTokens ?? 4096 }),
  }, opts);

  return { text: response.output_text, tokensIn, tokensOut };
}

export const TTS_MODEL = process.env.OPENAI_MODEL_TTS ?? "gpt-4o-mini-tts";
export const TTS_VOICE = process.env.OPENAI_TTS_VOICE ?? "cedar";

const TTS_STYLE = "Read this morning briefing aloud like a calm, clear news presenter. Steady pace, neutral tone, short pauses between items.";

function speechBody(text: string) {
  return {
    model: TTS_MODEL,
    voice: TTS_VOICE,
    input: text,
    instructions: TTS_STYLE,
    response_format: "mp3" as const,
  };
}

/**
 * Text to speech, MP3. The one model call here that is not a Responses call: the speech endpoint
 * has no `store` and no `service_tier` parameter, so the flex tier cannot be requested. It still
 * gets `withFlexRetry`, and callers cache the result, so a text is spoken once.
 */
export async function speak(text: string): Promise<Buffer> {
  const response = await withFlexRetry(() => openai.audio.speech.create(speechBody(text)));
  recordAiCall();
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Scoped audio only. The caller wraps each SDK request, including the body read, and accounts for it
 * before another attempt. The SDK option disables any retry that would bypass the tracker.
 */
export async function speakTracked(
  text: string,
  aroundAttempt: (send: () => Promise<Buffer>) => Promise<Buffer>,
): Promise<Buffer> {
  const body = speechBody(text);
  const result = await withTrackedFlexRetry(aroundAttempt, async (request) => {
    const response = await request(() => openai.audio.speech.create(body, { maxRetries: 0 }));
    return Buffer.from(await response.arrayBuffer());
  });
  recordAiCall();
  return result;
}

export type { FunctionTool, ResponseInput, ResponseInputItem };

export interface ConverseOptions extends CallOptions {
  tools?: FunctionTool[];
}

export interface ConverseResult {
  text: string;
  /** Every item the model produced, to be fed back as input on the next turn of the loop. */
  output: ResponseInput;
  functionCalls: { callId: string; name: string; argumentsJson: string }[];
  tokensIn: number;
  tokensOut: number;
}

/**
 * One turn of a tool-calling conversation (used by src/ai/chat). The caller owns the loop: execute
 * `functionCalls`, append `function_call_output` items and call again. With `store: false` the full
 * item list (reasoning items included) must be replayed each turn, hence `output` is returned verbatim.
 */
export async function converse(
  systemPrompt: string,
  input: ResponseInput,
  opts: ConverseOptions = {},
): Promise<ConverseResult> {
  const { response, tokensIn, tokensOut } = await callModel("conversation", {
    model: SYNTHESIS_MODEL,
    reasoning: { effort: opts.reasoningEffort ?? "low" },
    instructions: systemPrompt,
    input,
    max_output_tokens: opts.maxOutputTokens ?? 4096,
    ...(opts.tools?.length ? { tools: opts.tools, tool_choice: "auto" as const } : {}),
  }, opts);

  const functionCalls = response.output
    .filter((item): item is Extract<typeof item, { type: "function_call" }> => item.type === "function_call")
    .map((item) => ({ callId: item.call_id, name: item.name, argumentsJson: item.arguments }));

  return {
    text: response.output_text,
    output: response.output as ResponseInput,
    functionCalls,
    tokensIn,
    tokensOut,
  };
}
