// Protects the scoped (account-metered) paths of src/ai/openai.ts: every provider attempt, including
// each retry, is reserved and settled by the caller's meter, the SDK's own retries are off, and a
// ledger or settlement failure never starts another paid request. `openai` is a recording fake.
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { ModelAttempt, ModelAttemptMeter, ModelAttemptUsage } from "../src/ai/openai";

type Params = Record<string, unknown>;
type Reply = { status?: string; output_text?: string; output?: unknown[]; service_tier?: string | null;
  usage?: { input_tokens: number; output_tokens: number; input_tokens_details?: { cached_tokens: number } };
  incomplete_details?: { reason: string }; };

let responseCalls: Params[] = [];
let responseOptions: (Params | undefined)[] = [];
let speechCalls: Params[] = [];
let speechOptions: (Params | undefined)[] = [];
let script: (Reply | Error)[] = [];
let speechScript: (Error | null)[] = [];
let sleeps: number[] = [];
let sleepSpy: ReturnType<typeof spyOn>;

class FakeOpenAI {
  responses = {
    create: async (params: Params, options?: Params) => {
      responseCalls.push(params);
      responseOptions.push(options);
      const next = script.shift() ?? { output_text: "{}", usage: { input_tokens: 1, output_tokens: 1 } };
      if (next instanceof Error) throw next;
      return { status: "completed", output: [], ...next };
    },
  };
  audio = {
    speech: {
      create: async (params: Params, options?: Params) => {
        speechCalls.push(params);
        speechOptions.push(options);
        const failure = speechScript.shift();
        if (failure) throw failure;
        return { arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
      },
    },
  };
}

// The real error classes: they carry no status and are named just "Error", which a stand-in would hide.
const sdk = await import("openai");
mock.module("openai", () => ({ ...sdk, default: FakeOpenAI }));
process.env.OPENAI_API_KEY ??= "test-key";
const { extractJson, synthesize, converse, speakTracked, usageTally, EXTRACTION_MODEL, SYNTHESIS_MODEL } = await import("../src/ai/openai?openai-tracking-test");

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const connectionLost = () => new sdk.APIConnectionError({});

beforeEach(() => {
  responseCalls = [];
  responseOptions = [];
  speechCalls = [];
  speechOptions = [];
  script = [];
  speechScript = [];
  sleeps = [];
  sleepSpy = spyOn(Bun, "sleep").mockImplementation((async (ms: number) => {
    sleeps.push(Number(ms));
  }) as typeof Bun.sleep);
});

afterEach(() => sleepSpy.mockRestore());

function expectRules(params: Params) {
  expect(params.store).toBe(false);
  expect(params.service_tier).toBe("flex");
  expect(params).not.toHaveProperty("temperature");
  expect(params).not.toHaveProperty("max_tokens");
  expect(typeof params.max_output_tokens).toBe("number");
}

test("tracked speech reserves and settles each 429 retry separately and disables hidden SDK retries", async () => {
  const rejected = httpError(429);
  speechScript.push(rejected, null);
  const steps: string[] = [];
  const result = await speakTracked("Synthetic briefing.", async (send) => {
    steps.push(`before ${speechCalls.length}`);
    try {
      const mp3 = await send();
      steps.push(`after ${speechCalls.length}`);
      expect(mp3).toEqual(Buffer.from([1, 2, 3]));
      return mp3;
    } catch (error) {
      expect(error).toBe(rejected);
      steps.push(`reject ${speechCalls.length}`);
      throw error;
    }
  });

  expect(steps).toEqual(["before 0", "reject 1", "before 1", "after 2"]);
  expect(sleeps).toEqual([2000]);
  expect(result).toEqual(Buffer.from([1, 2, 3]));
  expect(speechOptions).toEqual([{ maxRetries: 0 }, { maxRetries: 0 }]);
  expect(speechCalls[0]).toEqual(speechCalls[1]);
  expect(speechCalls[0]).toMatchObject({ input: "Synthetic briefing.", response_format: "mp3" });
  expect(speechCalls[0]).not.toHaveProperty("store");
  expect(speechCalls[0]).not.toHaveProperty("service_tier");
  expect(responseCalls).toHaveLength(0);
});

test("tracked speech does not retry at ledger preflight or after finalization fails", async () => {
  const reserveFailed = httpError(503);
  await expect(speakTracked("Synthetic.", async () => { throw reserveFailed; })).rejects.toBe(reserveFailed);
  expect(speechCalls).toHaveLength(0);

  const afterSuccess = connectionLost();
  await expect(speakTracked("Synthetic.", async (send) => {
    await send();
    throw afterSuccess;
  })).rejects.toBe(afterSuccess);
  expect(speechCalls).toHaveLength(1);

  const providerRateLimit = httpError(429);
  const afterFailure = httpError(429); // Same status is not the same provider error.
  speechScript.push(providerRateLimit, null);
  await expect(speakTracked("Synthetic.", async (send) => {
    try { await send(); } catch (error) { expect(error).toBe(providerRateLimit); }
    throw afterFailure;
  })).rejects.toBe(afterFailure);
  expect(speechCalls).toHaveLength(2);
  expect(sleeps).toEqual([]);
});

test("tracked speech allows neither a duplicate nor a late untracked request", async () => {
  let savedSend: (() => Promise<Buffer>) | undefined;
  await expect(speakTracked("Synthetic.", async (send) => {
    savedSend = send;
    await send();
    return send();
  })).rejects.toThrow("only once");
  expect(speechCalls).toHaveLength(1);
  await expect(savedSend!()).rejects.toThrow("only once");
  expect(speechCalls).toHaveLength(1);

  await expect(speakTracked("Synthetic.", async () => Buffer.alloc(0))).rejects.toThrow("did not await");
  expect(speechCalls).toHaveLength(1);
  expect(sleeps).toEqual([]);
});

test("tracked speech does not retry a permanent provider rejection", async () => {
  const failed = httpError(400);
  speechScript.push(failed);
  await expect(speakTracked("Synthetic.", (send) => send())).rejects.toBe(failed);
  expect(speechCalls).toHaveLength(1);
  expect(sleeps).toEqual([]);
});

test("metered JSON accounts for 429 and incomplete replies before each retry", async () => {
  const rateLimit = httpError(429), contexts: ModelAttempt[] = [], receipts: ModelAttemptUsage[] = [], timing: string[] = [];
  script.push(rateLimit, { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output_text: "{",
    usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 3 } }, service_tier: "default",
  }, { output_text: '{"ready":true}', usage: { input_tokens: 11, output_tokens: 8 }, service_tier: "flex" });
  const attemptMeter: ModelAttemptMeter = async (attempt, send) => {
    contexts.push(attempt);
    timing.push(`reserved ${responseCalls.length}`);
    try {
      const { result, usage } = await send();
      receipts.push(usage);
      timing.push(`settled ${responseCalls.length}`);
      return result;
    } catch (error) {
      expect(error).toBe(rateLimit);
      timing.push(`rejected ${responseCalls.length}`);
      throw error;
    }
  };
  const tally = usageTally();
  expect(await extractJson("System", "Synthetic", { attemptMeter, onUsage: tally.onUsage })).toEqual({ ready: true });
  expect(contexts).toEqual(Array(3).fill({ operation: "extraction", model: EXTRACTION_MODEL, requestedTier: "flex" }));
  expect(timing).toEqual(["reserved 0", "rejected 1", "reserved 1", "settled 2", "reserved 2", "settled 3"]);
  expect(receipts).toEqual([
    { inputTokens: 10, outputTokens: 5, cachedInputTokens: 3, reportedTier: "default" },
    { inputTokens: 11, outputTokens: 8, cachedInputTokens: null, reportedTier: "flex" } ]);
  expect(tally).toMatchObject({ tokensIn: 21, tokensOut: 13 });
  expect(responseCalls.map((call) => call.max_output_tokens)).toEqual([2000, 2000, 8000]);
  expect(responseOptions).toEqual(Array(3).fill({ maxRetries: 0 }));
  responseCalls.forEach(expectRules);
  expect(sleeps).toEqual([2000]);
});

test("meter tags synthesis and conversation and distinguishes zero from unreported usage", async () => {
  const receipt: Array<[ModelAttempt, ModelAttemptUsage]> = [];
  const attemptMeter: ModelAttemptMeter = async (attempt, send) => {
    const { result, usage } = await send(); receipt.push([attempt, usage]); return result;
  };
  script.push({ output_text: "Summary", usage: { input_tokens: 9, output_tokens: 0, input_tokens_details: { cached_tokens: 0 } } },
    { output_text: "Conversation", usage: undefined, service_tier: null });
  expect(await synthesize("System", "Synthetic", { attemptMeter })).toEqual({ text: "Summary", tokensIn: 9, tokensOut: 0 });
  expect(await converse("System", [], { attemptMeter })).toMatchObject({ text: "Conversation", tokensIn: 0, tokensOut: 0 });
  expect(receipt).toEqual([
    [{ operation: "synthesis", model: SYNTHESIS_MODEL, requestedTier: "flex" },
      { inputTokens: 9, outputTokens: 0, cachedInputTokens: 0, reportedTier: null }],
    [{ operation: "conversation", model: SYNTHESIS_MODEL, requestedTier: "flex" },
      { inputTokens: null, outputTokens: null, cachedInputTokens: null, reportedTier: null }] ]);
  expect(responseOptions).toEqual(Array(2).fill({ maxRetries: 0 }));
});

test("metered text never retries a ledger failure", async () => {
  const reserve = httpError(503), settle = connectionLost(), provider = httpError(429), replacement = httpError(429);
  await expect(synthesize("System", "Synthetic", { attemptMeter: async () => { throw reserve; } })).rejects.toBe(reserve);
  expect(responseCalls).toHaveLength(0);
  script.push({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }, provider);
  await expect(extractJson("System", "Synthetic", {
    attemptMeter: async (_attempt, send) => { await send(); throw settle; },
  })).rejects.toBe(settle);
  expect(responseCalls).toHaveLength(1); // Neither flex nor extraction cap retry.
  await expect(converse("System", [], {
    attemptMeter: async (_attempt, send) => {
      try { await send(); } catch (error) { expect(error).toBe(provider); }
      throw replacement;
    },
  })).rejects.toBe(replacement);
  expect(responseCalls).toHaveLength(2);
  expect(sleeps).toEqual([]);
});
