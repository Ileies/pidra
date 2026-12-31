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
import { makeFlexRetry } from "./flex-retry";
import { fetchWithDeadline, MODEL_TIMEOUT_ATTEMPTS, MODEL_TIMEOUT_MS, ModelTimeout, STANDARD_FALLBACK_TIMEOUT_MS } from "./model-timeout";
import { assertAnswering, flexIsSilent, noteAnswer, noteUnanswered } from "./model-watch";
import { EXTRACTION_MODEL, SYNTHESIS_MODEL } from "./models";
import { stripControlChars } from "../util/text";
import { recordAiCall, recordUsage } from "../util/trace";
import { assertModelBudget, chargeModelUsage } from "../usage/account-budget";
import { noteModelUsage } from "../usage/model-usage";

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

const { withFlexRetry, withTrackedFlexRetry } = makeFlexRetry({ isTimeout, isRetryable });

export { EXTRACTION_MODEL, SYNTHESIS_MODEL, withFlexRetry };

export type { ModelAttempt, ModelAttemptMeter, ModelAttemptUsage };

/** What every Responses call lets its caller tune, and the usage callback they all share. */
export interface CallOptions {
  /** Synthesis accepts `0` to omit the API cap; omission keeps its default. */
  maxOutputTokens?: number;
  reasoningEffort?: ReasoningEffort;
  onUsage?: (tokensIn: number, tokensOut: number) => void;
  /** Scoped calls only: reserve before sending, settle before returning the opaque result. */
  attemptMeter?: ModelAttemptMeter;
  /**
   * For a call a briefing cannot do without. When flex gives no answer (one silent request, or 429
   * until the backoff is spent), the call is sent once more on the standard tier, which costs more
   * but is not queued, with these settings in place of the caller's. An exception to "flex only" in
   * CLAUDE.md; the fallback is logged and metered as `requestedTier: "default"`.
   */
  standardFallback?: { reasoningEffort: ReasoningEffort; maxOutputTokens: number };
  /**
   * For the many calls that read the day's items (`pipeline/phase2-extract.ts`), the other exception: sent on the standard
   * tier, otherwise unchanged, only while the model watch counts flex as silent. One stuck request is not enough.
   */
  standardWhenSilent?: boolean;
  /** Synthesis only: throw when the reply ends `incomplete` instead of returning cut-off text. */
  completeOnly?: boolean;
  /** Give up on flex after one request of this length, for a caller that asks again itself. */
  timeoutMs?: number;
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
  { onUsage, attemptMeter, standardFallback, standardWhenSilent, timeoutMs }: CallOptions,
) {
  assertModelBudget();
  type Body = Omit<ResponseCreateParamsNonStreaming, "service_tier"> & { model: string; service_tier: "flex" | "default" };
  // One tier's worth of sending: the backoff retries, and the meter when the caller has one.
  const sendMetered = (body: Body, meter: ModelAttemptMeter, timeoutAttempts: number, requestOptions: { timeout?: number }) =>
    withTrackedFlexRetry<ModelResponse, { result: ModelResponse; usage: ModelAttemptUsage }>(
      (sendOnce) => {
        assertAnswering(body.service_tier);
        return meter({ operation, model: body.model, requestedTier: body.service_tier }, sendOnce);
      },
      async (request) => {
        // Every SDK request and explicit retry must go through the meter, even on incomplete JSON.
        const result = await request(() => openai.responses.create(body, { maxRetries: 0, ...requestOptions }));
        const usage = {
          inputTokens: result.usage?.input_tokens ?? null,
          outputTokens: result.usage?.output_tokens ?? null,
          cachedInputTokens: result.usage?.input_tokens_details?.cached_tokens ?? null,
          reportedTier: result.service_tier ?? null,
        };
        return { result, usage };
      },
      timeoutAttempts,
    );
  const send = async (body: Body, timeoutAttempts: number, requestOptions: { timeout?: number }) => {
    const startedAt = Date.now();
    try {
      const response = attemptMeter
        ? await sendMetered(body, attemptMeter, timeoutAttempts, requestOptions)
        : await withFlexRetry(async () => {
          assertAnswering(body.service_tier);
          return openai.responses.create(body, requestOptions.timeout === undefined ? undefined : requestOptions);
        }, timeoutAttempts);
      noteAnswer(body.service_tier);
      return response;
    } catch (err) {
      if (err instanceof ModelTimeout || isRetryable(err)) noteUnanswered(body.service_tier, startedAt);
      throw err;
    }
  };

  const flexBody: Body = { ...params, store: false, service_tier: "flex" };
  let response: ModelResponse;
  try {
    // With a fallback behind it, one silent flex request is enough: the second try would cost
    // another full deadline, and the standard tier is the better second try.
    response = await send(flexBody, standardFallback || timeoutMs ? 1 : MODEL_TIMEOUT_ATTEMPTS, timeoutMs ? { timeout: timeoutMs } : {});
  } catch (err) {
    // Only "flex is not answering": a timeout, or 429 ("no flex capacity") through the whole backoff.
    const flexUnavailable = err instanceof ModelTimeout || (err as { status?: number }).status === 429;
    if (!flexUnavailable || !(standardFallback || (standardWhenSilent && flexIsSilent()))) throw err;
    console.warn(`[OpenAI] Flex gave no answer (${(err as Error).message}), sending ${operation} on the standard tier`);
    const standardBody: Body = {
      ...flexBody,
      service_tier: "default",
      ...(standardFallback && {
        reasoning: { ...flexBody.reasoning, effort: standardFallback.reasoningEffort },
        max_output_tokens: standardFallback.maxOutputTokens,
      }),
    };
    // The SDK's own limit raises the same timeout error the flex path handles; the shorter of it
    // and the client-wide deadline wins.
    response = await send(standardBody, 1, { timeout: STANDARD_FALLBACK_TIMEOUT_MS });
  }
  const tokensIn = response.usage?.input_tokens ?? 0;
  const tokensOut = response.usage?.output_tokens ?? 0;
  recordAiCall();
  recordUsage(tokensIn, tokensOut);
  chargeModelUsage(tokensIn, tokensOut);
  await noteModelUsage(tokensIn, tokensOut);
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

  if (opts.completeOnly && response.status === "incomplete") {
    throw new Error(`OpenAI synthesis incomplete: ${response.incomplete_details?.reason ?? "unknown"}`);
  }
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
