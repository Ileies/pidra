// A whole briefing run (src/pipeline/run.ts) against real SQL while the model answers nothing after extraction: the
// report is still written, from the extracted items and the day's mails. Only Phase 1, the model and push are stand-ins.
import { expect, mock, spyOn, test } from "bun:test";
import { requireTenantId } from "../src/db/tenant-id";
import { ModelTimeout } from "../src/ai/model-timeout";
import { BRIDGE_OWNER_ID, superuserSql, useTestDatabase } from "./fixtures/database";

process.env.OPENAI_API_KEY ??= "synthetic-key-for-import";
const DAY = "2031-04-03";

const database = await useTestDatabase();
const su = superuserSql(database);
const real = await import("../src/ai/openai");
let asked = 0;
const silent = async () => { asked++; throw new ModelTimeout(new Error("no answer")); };
mock.module("../src/ai/openai", () => ({ ...real, extractJson: silent, synthesize: silent, converse: silent }));
mock.module("../src/pipeline/phase1-ingest", () => ({ runPhase1: async () => ({ failures: [] }) }));
mock.module("../src/push", () => ({
  sendPushNotifications: async () => {}, sendFailureNotification: async () => {}, sendNewQuestionsNotification: async () => {}, sendCostAlarm: async () => {},
}));
const { runPipeline } = await import("../src/pipeline/run");
const owner = requireTenantId(BRIDGE_OWNER_ID);

async function seed(sourceType: string, sourceName: string, raw: string, json?: Record<string, unknown>, score = 4): Promise<string> {
  const [item] = await su`insert into raw_items (user_id, run_date, source_type, source_name, message_id, raw_content)
    values (${owner}, ${DAY}, ${sourceType}, ${sourceName}, ${crypto.randomUUID()}, ${raw}) returning id` as unknown as [{ id: string }];
  if (!json) return item.id;
  const [row] = await su`insert into extractions (user_id, raw_item_id, run_date, extracted_json, relevance_score, effective_relevance, novelty, ai_failed)
    values (${owner}, ${item.id}, ${DAY}, ${json}, ${score}, ${score}, 'new', false) returning id` as unknown as [{ id: string }];
  return row.id;
}

test("a model that stays silent for both sections costs their wording, not the report", async () => {
  for (const method of ["log", "warn", "error"] as const) spyOn(console, method).mockImplementation(() => {});
  spyOn(Bun, "sleep").mockImplementation((async () => {}) as typeof Bun.sleep);
  const claim = await seed("newsletter", "Example Weekly", "x", { headline: "Chip A ships", key_claim: "It shipped.", substance: "fact", topic_tags: ["AI"], entities: [] }, 5);
  const letter = await seed("personal_email", "office@example.test", `Subject: Lease 🎉\nFrom: Office <office@example.test>\n\nPlease sign.`,
    { type: "reply_needed", email_category: "personal_important", urgency: "high", action_required: "Sign the lease", deadline: DAY });
  await seed("calendar", "Google Calendar", JSON.stringify({ id: "e", title: "Dentist", start: `${DAY}T09:30:00+02:00`, end: `${DAY}T10:00:00+02:00`, location: null, description: null, attendees: [], is_all_day: false }));

  const report = await runPipeline(owner, DAY);

  expect(asked).toBeGreaterThan(1);
  expect(report).toContain("**Lease 🎉** from office@example.test: Sign the lease. Due today.");
  expect(report).toContain("**Dentist** today at 09:30 to 10:00.");
  expect(report).toContain("**Chip A ships** It shipped.");

  const [run] = await su`select status, failed_step, step_errors from pipeline_runs where user_id = ${owner}` as unknown as [{ status: string; failed_step: string | null; step_errors: { step: string }[] }];
  expect([run.status, run.failed_step]).toEqual(["completed", null]);
  expect(run.step_errors.map((e) => e.step)).toEqual(expect.arrayContaining(["phase5-section1", "phase5-section2"]));

  const [stored] = await su`select report_json from daily_reports where user_id = ${owner} and report_date = ${DAY}` as unknown as [{ report_json: { personal: { urgency: string; entries: { refIds: string[] }[] }[] } }];
  expect(stored.report_json.personal.map((g) => g.urgency)).toEqual(["high"]);
  expect(stored.report_json.personal[0]!.entries.flatMap((e) => e.refIds)).toEqual([letter]);
  const included = await su`select id from extractions where included_in_report` as unknown as { id: string }[];
  expect(included.map((r) => r.id).sort()).toEqual([claim, letter].sort());
});
