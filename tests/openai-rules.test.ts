// Protects the OpenAI API rules in CLAUDE.md as they apply to the one client in src/ai/openai.ts:
// every Responses call carries store:false and the flex tier, never temperature, max_tokens or a
// hosted web_search tool; 429, 5xx and connection errors are retried with the flex backoff and
// anything else is not; the speech endpoint is the one call without store and service_tier.
// The `openai` package is a fake that records the exact params; Bun.sleep is a spy.
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";

type Params = Record<string, unknown>;
type Reply = { status?: string; output_text?: string; output?: unknown[];
  usage?: { input_tokens: number; output_tokens: number };
  incomplete_details?: { reason: string }; };

let responseCalls: Params[] = [];
let responseOptions: (Params | undefined)[] = [];
let speechCalls: Params[] = [];
let speechOptions: (Params | undefined)[] = [];
let script: (Reply | Error)[] = [];
let speechScript: (Error | null)[] = [];
let sleeps: number[] = [];
let sleepSpy: ReturnType<typeof spyOn>;

let clientOptions: Params = {};

class FakeOpenAI {
  constructor(options: Params) { clientOptions = options; }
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
const { extractJson, synthesize, converse, speak, withFlexRetry, usageTally } =await import("../src/ai/openai?openai-rules-test");

const { ModelTimeout } = await import("../src/ai/model-timeout");
const { withModelWatch } = await import("../src/ai/model-watch");

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const connectionLost = () => new sdk.APIConnectionError({});
const timedOut = () => new sdk.APIConnectionTimeoutError();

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
  const tools = (params.tools ?? []) as { type: string }[];
  expect(tools.some((t) => t.type.startsWith("web_search"))).toBe(false);
}

test("extractJson, synthesize and converse all send store:false, flex, max_output_tokens and no temperature", async () => {
  script.push({ output_text: '{"a":1}' });
  expect(await extractJson("sys", "user")).toEqual({ a: 1 });
  script.push({ output_text: "text" });
  await synthesize("sys", "user");
  script.push({ output_text: "text" });
  await converse("sys", [{ role: "user", content: "hi" }], { tools: [{ type: "function", name: "t", description: "", parameters: {}, strict: false }] });

  expect(responseCalls).toHaveLength(3);
  expect(responseOptions).toEqual([undefined, undefined, undefined]);
  responseCalls.forEach(expectRules);
});

test("extractJson defaults: low effort, a 2000 token cap, json_object without a schema, strict json_schema with one", async () => {
  script.push({ output_text: "{}" }, { output_text: "{}" });
  await extractJson("sys", "user");
  await extractJson("sys", "user", { schema: { name: "s", schema: { type: "object" } }, maxOutputTokens: 500, reasoningEffort: "medium" });

  expect(responseCalls[0]).toMatchObject({ max_output_tokens: 2000, reasoning: { effort: "low" }, text: { format: { type: "json_object" } } });
  expect(String(responseCalls[0].input)).toMatch(/json/i);
  expect(responseCalls[1]).toMatchObject({ max_output_tokens: 500, reasoning: { effort: "medium" }, text: { format: { type: "json_schema", name: "s", strict: true } } });
});

test("synthesize and converse defaults", async () => {
  await synthesize("sys", "user");
  await converse("sys", []);

  expect(responseCalls[0]).toMatchObject({ max_output_tokens: 4096, reasoning: { effort: "medium" }, instructions: "sys" });
  expect(responseCalls[1]).toMatchObject({ max_output_tokens: 4096, reasoning: { effort: "low" } });
  expect(responseCalls[1]).not.toHaveProperty("tools");
});

test("synthesize omits the API cap for zero and preserves explicit positive caps", async () => {
  await synthesize("sys", "user", { maxOutputTokens: 0, reasoningEffort: "high" });
  await synthesize("sys", "user", { maxOutputTokens: 8000 });

  expect(responseCalls[0]).not.toHaveProperty("max_output_tokens");
  expect(responseCalls[0]).toMatchObject({ store: false, service_tier: "flex", reasoning: { effort: "high" } });
  expect(responseCalls[1]).toMatchObject({ max_output_tokens: 8000 });
});

test("converse passes tools with tool_choice auto, and reports the function calls the model made", async () => {
  script.push({ output_text: "", output: [{ type: "function_call", call_id: "c1", name: "write_note", arguments: '{"x":1}' }, { type: "message" }] });
  const out = await converse("sys", [], { tools: [{ type: "function", name: "write_note", description: "", parameters: {}, strict: false }] });

  expect(responseCalls[0].tool_choice).toBe("auto");
  expect(out.functionCalls).toEqual([{ callId: "c1", name: "write_note", argumentsJson: '{"x":1}' }]);
  expect(out.output).toHaveLength(2);
});

test("an incomplete extraction is retried once with a 4x ceiling, and a second one throws with the reason", async () => {
  script.push({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }, { output_text: '{"ok":true}' });
  expect(await extractJson("sys", "user")).toEqual({ ok: true });
  expect(responseCalls.map((p) => p.max_output_tokens)).toEqual([2000, 8000]);

  responseCalls = [];
  script.push({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }, { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
  await expect(extractJson("sys", "user")).rejects.toThrow("incomplete after 2 attempts: max_output_tokens");
  expect(responseCalls).toHaveLength(2);
});

test("an empty extraction throws instead of parsing nothing", async () => {
  script.push({ output_text: "" });
  await expect(extractJson("sys", "user")).rejects.toThrow("Empty response");
});

test("token usage reaches the callback and the tally, and a missing usage counts as zero", async () => {
  const tally = usageTally();
  script.push({ output_text: "a", usage: { input_tokens: 10, output_tokens: 4 } }, { output_text: "b", usage: { input_tokens: 5, output_tokens: 1 } }, { output_text: "c", usage: undefined });
  const first = await synthesize("s", "u", { onUsage: tally.onUsage });
  await synthesize("s", "u", { onUsage: tally.onUsage });
  await synthesize("s", "u", { onUsage: tally.onUsage });

  expect(first).toMatchObject({ tokensIn: 10, tokensOut: 4 });
  expect(tally).toMatchObject({ tokensIn: 15, tokensOut: 5 });
});

test("control characters are stripped from the user content before it is sent", async () => {
  await synthesize("sys", "a\u0000b\u0007c");
  expect(responseCalls[0].input).toBe("abc");
});

test("a 429 is retried with the flex backoff (2 s, then 8 s) and the same params every time", async () => {
  script.push(httpError(429), httpError(429), { output_text: "done" });
  const out = await synthesize("sys", "user");

  expect(out.text).toBe("done");
  expect(responseCalls).toHaveLength(3);
  expect(sleeps).toEqual([2000, 8000]);
  responseCalls.forEach(expectRules);
  expect(responseCalls[2]).toEqual(responseCalls[0]);
});

test("the flex retry gives up after four tries with the last error, waiting 2 s, 8 s and 20 s", async () => {
  script.push(httpError(429), httpError(500), httpError(503), httpError(429));

  await expect(synthesize("sys", "user")).rejects.toMatchObject({ status: 429 });

  expect(responseCalls).toHaveLength(4);
  expect(sleeps).toEqual([2000, 8000, 20000]);
});

test("5xx and connection errors are retried; other 4xx and plain errors are not", async () => {
  script.push(httpError(502), connectionLost(), httpError(409), { output_text: "ok" });
  expect((await synthesize("s", "u")).text).toBe("ok");
  expect(responseCalls).toHaveLength(4);

  for (const err of [httpError(400), httpError(401), httpError(404), new Error("boom")]) {
    responseCalls = [];
    script.push(err, { output_text: "never" });
    await expect(synthesize("s", "u")).rejects.toBe(err);
    expect(responseCalls).toHaveLength(1);
    script.length = 0;
  }
});

test("the client has a 15 minute limit and leaves every retry to withFlexRetry", () => {
  expect(clientOptions).toMatchObject({ timeout: 15 * 60_000, maxRetries: 0 });
});

test("the client's fetch turns Bun's own limit off and keeps the caller's abort", async () => {
  const seen: (RequestInit & { timeout?: unknown })[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (_url: unknown, init: RequestInit) => {
    seen.push(init);
    return new Response("{}");
  }) as unknown as typeof fetch);
  try {
    const caller = new AbortController();
    await (clientOptions.fetch as typeof fetch)("http://localhost/", { method: "POST", signal: caller.signal });
    expect(seen[0]).toMatchObject({ method: "POST", timeout: false });
    expect(seen[0]!.signal!.aborted).toBe(false);
    caller.abort();
    expect(seen[0]!.signal!.aborted).toBe(true);
  } finally { fetchSpy.mockRestore(); }
});

test("a timeout is asked again once, and a second one ends in ModelTimeout", async () => {
  script.push(timedOut(), { output_text: "late" });
  expect((await synthesize("s", "u")).text).toBe("late");
  expect(responseCalls).toHaveLength(2);

  // The second kind is what the deadline raises while the body is being read.
  responseCalls = [];
  script.push(timedOut(), new DOMException("The operation timed out.", "TimeoutError"), { output_text: "never" });
  await expect(synthesize("s", "u")).rejects.toBeInstanceOf(ModelTimeout);
  expect(responseCalls).toHaveLength(2);
});

test("a call with its own shorter limit is sent once, still on flex", async () => {
  script.push(timedOut(), { output_text: "never" });
  await expect(synthesize("s", "u", { timeoutMs: 60_000 })).rejects.toBeInstanceOf(ModelTimeout);
  expect(responseCalls).toHaveLength(1);
  expectRules(responseCalls[0]!);
  expect(responseOptions).toEqual([{ timeout: 60_000 }]);
});

test("a timeout after quick failures still gets its one retry", async () => {
  script.push(httpError(429), timedOut(), { output_text: "ok" });
  expect((await synthesize("s", "u")).text).toBe("ok");
  expect(responseCalls).toHaveLength(3);
});

test("withFlexRetry is usable on its own and counts a retry per wait", async () => {
  let calls = 0;
  const result = await withFlexRetry(async () => {
    if (++calls < 2) throw httpError(429);
    return "fine";
  });
  expect(result).toBe("fine");
  expect(sleeps).toEqual([2000]);
});

test("speech is the one call without store and service_tier, and it keeps the retry", async () => {
  speechScript.push(httpError(429), null);
  const mp3 = await speak("Good morning.");

  expect(speechCalls).toHaveLength(2);
  expect(speechOptions).toEqual([undefined, undefined]);
  for (const params of speechCalls) {
    expect(params).not.toHaveProperty("store");
    expect(params).not.toHaveProperty("service_tier");
    expect(params).toMatchObject({ input: "Good morning.", response_format: "mp3" });
  }
  expect(sleeps).toEqual([2000]);
  expect([...mp3]).toEqual([1, 2, 3]);
  expect(responseCalls).toHaveLength(0);
});

const FALLBACK = { reasoningEffort: "medium" as const, maxOutputTokens: 16_000 };

test("with a standard fallback, one silent flex request is followed by one standard request at the fallback's settings", async () => {
  script.push(timedOut(), { output_text: "standard" });
  const out = await synthesize("s", "u", { reasoningEffort: "high", maxOutputTokens: 32_000, standardFallback: FALLBACK });
  expect(out.text).toBe("standard");
  expect(responseCalls).toHaveLength(2);
  expect(responseCalls[0]).toMatchObject({ service_tier: "flex", store: false, max_output_tokens: 32_000, reasoning: { effort: "high" } });
  expect(responseCalls[1]).toMatchObject({ service_tier: "default", store: false, max_output_tokens: 16_000, reasoning: { effort: "medium" } });
  expect(responseOptions[1]).toEqual({ timeout: 10 * 60_000 });
});

test("a standard fallback also answers a 429 that outlasts the flex backoff", async () => {
  script.push(httpError(429), httpError(429), httpError(429), httpError(429), { output_text: "standard" });
  expect((await synthesize("s", "u", { standardFallback: FALLBACK })).text).toBe("standard");
  expect(responseCalls.map((c) => c.service_tier)).toEqual(["flex", "flex", "flex", "flex", "default"]);
});

test("a standard fallback is not tried for an error that is not flex being silent, and a silent standard tier ends in ModelTimeout", async () => {
  script.push(httpError(400));
  await expect(synthesize("s", "u", { standardFallback: FALLBACK })).rejects.toMatchObject({ status: 400 });
  expect(responseCalls).toHaveLength(1);

  responseCalls = [];
  script.push(timedOut(), timedOut(), { output_text: "never" });
  await expect(synthesize("s", "u", { standardFallback: FALLBACK })).rejects.toBeInstanceOf(ModelTimeout);
  expect(responseCalls.map((c) => c.service_tier)).toEqual(["flex", "default"]);
});

test("without a standard fallback nothing is ever sent on another tier", async () => {
  script.push(timedOut(), timedOut());
  await expect(synthesize("s", "u")).rejects.toBeInstanceOf(ModelTimeout);
  expect(responseCalls.map((c) => c.service_tier)).toEqual(["flex", "flex"]);
});

test("a reading call goes to the standard tier unchanged, but only while flex counts as silent", async () => {
  let now = 1_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const read = () => extractJson("s", "u", { maxOutputTokens: 700, standardWhenSilent: true });
  try {
    // Outside a watch nothing ever counts as silent.
    script.push(timedOut(), timedOut());
    await expect(read()).rejects.toBeInstanceOf(ModelTimeout);
    expect(responseCalls.map((c) => c.service_tier)).toEqual(["flex", "flex"]);

    await withModelWatch(10 * 3_600_000, async () => {
      // One call without an answer, quickly: not silent yet, so it stays on flex.
      responseCalls = [];
      script.push(timedOut(), timedOut());
      await expect(read()).rejects.toBeInstanceOf(ModelTimeout);
      expect(responseCalls.map((c) => c.service_tier)).toEqual(["flex", "flex"]);

      // The call during which it becomes clear is not lost, and the next ones do not ask flex first.
      now += 21 * 60_000;
      script.push(timedOut(), timedOut());
      await read();
      await read();
      expect(responseCalls.slice(2).map((c) => c.service_tier)).toEqual(["flex", "flex", "default", "default"]);
      const [flex, standard] = [responseCalls[2]!, responseCalls[4]!];
      expect(standard).toEqual({ ...flex, service_tier: "default" });
      expect(standard).toMatchObject({ store: false, max_output_tokens: 700 });

      // Any other call still waits for flex to come back.
      responseCalls = [];
      await expect(extractJson("s", "u")).rejects.toBeInstanceOf(ModelTimeout);
      expect(responseCalls).toHaveLength(0);
    });
  } finally { clock.mockRestore(); }
});

test("completeOnly throws on an incomplete reply instead of returning cut-off text", async () => {
  script.push({ status: "incomplete", output_text: "cut", incomplete_details: { reason: "max_output_tokens" } });
  await expect(synthesize("s", "u", { completeOnly: true })).rejects.toThrow(/incomplete: max_output_tokens/);
  script.push({ status: "incomplete", output_text: "cut" });
  expect((await synthesize("s", "u")).text).toBe("cut");
});
