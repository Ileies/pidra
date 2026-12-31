// Phase 0 offline calculator. Reads only the content-free aggregates printed by usage.ts, one per account.
// Prices are supplied explicitly: a model list price, or a zero price, is never assumed.
import { z } from "zod";

const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const bucket = z.object({
  input_tokens: counter, output_tokens: counter, ai_calls: counter,
  search_requests: counter, flex_retries: counter,
}).strict();
const work = z.object({
  potential_neutral_desks: bucket.optional(), reader_work: bucket.optional(),
  mixed_extraction: bucket.optional(), other_unallocated: bucket.optional(),
}).strict();
const outside = z.object({ input_tokens: counter, output_tokens: counter, ai_calls: counter }).strict();
export const usageSchema = z.object({
  from_inclusive_utc: z.iso.date(), until_exclusive_utc: z.iso.date(),
  attempted_runs: counter, completed_runs: counter, delivered_report_dates: counter,
  failed_runs: counter, other_status_runs: counter, runs_without_trace: counter, unfinished_spans: counter,
  run_audio_estimate_usd: z.number().nonnegative(),
  traced_work: work,
  outside_briefings: z.object({ assistant: outside.optional(), deepen: outside.optional(), meta_run: outside.optional() }).strict(),
  context_builds: z.object({ runs: counter, runs_without_tokens: counter, input_tokens: counter, output_tokens: counter }).strict(),
}).strict();
const reportSchema = z.array(z.object({ account: z.string(), package: z.string(), usage: z.unknown() }).strict()).min(1);
const ratesSchema = z.object({
  inputUsdPerMillion: z.number().nonnegative(),
  outputUsdPerMillion: z.number().nonnegative(),
  braveUsdPerThousand: z.number().nonnegative(),
}).strict();

/** Gross scenario at supplied effective rates, not invoiced spend. Include failed attempts in the
 * numerator and count successful report dates once. */
export function estimate(rawUsage: unknown, rawRates: unknown) {
  const u = usageSchema.parse(rawUsage);
  const rates = ratesSchema.parse(rawRates);
  const textUsd = (t: { input_tokens: number; output_tokens: number }) =>
    (t.input_tokens * rates.inputUsdPerMillion + t.output_tokens * rates.outputUsdPerMillion) / 1e6;
  const breakdown = Object.entries(u.traced_work).flatMap(([group, b]) => {
    if (!b) return [];
    const search = b.search_requests * rates.braveUsdPerThousand / 1e3;
    return [{ group, input_tokens: b.input_tokens, output_tokens: b.output_tokens, ai_calls: b.ai_calls,
      search_requests: b.search_requests, flex_retries: b.flex_retries, text_usd: textUsd(b), search_usd: search }];
  });
  const sum = (pick: (b: (typeof breakdown)[number]) => number) => breakdown.reduce((n, b) => n + pick(b), 0);
  const total = sum((b) => b.text_usd + b.search_usd) + u.run_audio_estimate_usd;
  return {
    period: [u.from_inclusive_utc, u.until_exclusive_utc], rates, breakdown,
    attempted_runs: u.attempted_runs, completed_runs: u.completed_runs, failed_runs: u.failed_runs,
    delivered_report_dates: u.delivered_report_dates, other_status_runs: u.other_status_runs,
    runs_without_trace: u.runs_without_trace, unfinished_spans: u.unfinished_spans,
    run_audio_estimate_usd: u.run_audio_estimate_usd,
    measured_pipeline_estimate_usd: total,
    estimate_per_attempted_run_usd: u.attempted_runs ? total / u.attempted_runs : null,
    estimate_per_delivered_report_date_usd: u.delivered_report_dates ? total / u.delivered_report_dates : null,
    outside_briefings: Object.entries(u.outside_briefings).flatMap(([kind, t]) => t ? [{ kind, ...t, text_usd: textUsd(t) }] : []),
    context_builds: { ...u.context_builds, text_usd: textUsd(u.context_builds) },
    caveats: [
      "Counts are keyed by UTC report date, not invoice timestamps. Audio is estimated and attributed to the report's run.",
      "Potential neutral work is an opportunity, not already shared; old news inputs included reader context. Mixed extraction is not split.",
      "Text assumes the supplied effective rates for all measured tokens. Model mix, caching, failed calls without usage, and credits are not fully instrumented.",
      "Outside work and context builds are listed apart, not in the per-briefing estimates; builds without recorded tokens count as free there. Searches outside a briefing and infrastructure are excluded.",
    ],
  };
}

/** `estimate` for every account of a usage.ts report. */
export function estimateAll(rawReport: unknown, rates: unknown) {
  return reportSchema.parse(rawReport).map(({ usage, ...account }) => ({ ...account, ...estimate(usage, rates) }));
}

if (import.meta.main) {
  const [file, ...prices] = Bun.argv.slice(2);
  if (!file || prices.length !== 3 || prices.some((p) => !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(p))) {
    console.error("Usage: bun run scripts/phase0/cost.ts <usage.json> <input USD/MTok> <output USD/MTok> <Brave USD/1K>");
    process.exit(2);
  }
  try {
    const [inputUsdPerMillion, outputUsdPerMillion, braveUsdPerThousand] = prices.map(Number);
    console.log(JSON.stringify(estimateAll(await Bun.file(file).json(), { inputUsdPerMillion, outputUsdPerMillion, braveUsdPerThousand }), null, 2));
  } catch {
    // Invalid input may itself contain sensitive keys or text: do not echo it in validation errors.
    console.error("Invalid aggregate JSON or rate inputs. Use only the output of scripts/phase0/usage.ts.");
    process.exitCode = 1;
  }
}
