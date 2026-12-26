// The whole morning job (src/pipeline/briefings.ts) of two accounts against real SQL and the real model client while the
// provider answers nothing, answers again later, or answers on the standard tier only: every account gets a report, read
// on the tier that answers, which names what was not read, long before systemd ends the job after 3 hours. Only Phase 1,
// the news desks, push and the `openai` package are stand-ins; the clock jumps ahead instead of waiting.
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { requireTenantId } from "../src/db/tenant-id";
import { addAccount, BRIDGE_OWNER_ID, superuserSql, useTestDatabase } from "./fixtures/database";

process.env.OPENAI_API_KEY ??= "synthetic-key-for-import";
const DAY = "2031-04-03", MIN = 60_000;

/** Virtual time: what waits side by side ends together, so the minutes counted here are those a real morning would take. */
const realNow = Date.now, realSleep = Bun.sleep;
let skew = 0, startedAt = 0;
const wait = async (ms: number) => {
  const until = Date.now() + ms;
  await realSleep(15);
  skew = Math.max(skew, until - realNow());
};
const minutes = () => (Date.now() - startedAt) / MIN;

type Params = { service_tier: string; input: string; instructions: string; text?: { format: { name?: string } } };
/** An answer that is none: "no flex capacity", at once. */
const REFUSED = "429";
/** Whether the provider answers this request, or the exact text it answers with. */
let answers: (params: Params, asked: number) => boolean | string = () => true;
let sent: { tier: string; at: number; operation: string }[] = [];

const CLASSIFIED = { type: "personal", email_category: "personal_important", urgency: "normal", action_required: "Reply", deadline: null };
const CLAIMS = { source: "x", date: DAY, skip_reason: null, items: [{ headline: "Chip A ships", key_claim: "It shipped.", substance: "fact", topic_tags: ["AI"], entities: [], relevance_score: 5 }] };
function reply({ text, instructions }: Params): string {
  if (text?.format.name === "newsletter_extraction") return JSON.stringify(CLAIMS);
  if (text) return text.format.name ? "{}" : JSON.stringify(CLASSIFIED);
  return instructions.includes("Section 2") ? "## Personal Action Center\n\n### Normal\n- Written by the model." : "## Intelligence Briefing\n\n### AI\n- Written by the model.\n- Twice.";
}
const sdk = await import("openai");
class FakeOpenAI {
  responses = { create: async (params: Params, options?: { timeout?: number }) => {
    // Questions, quick actions and the like name their own schema.
    const schema = params.text?.format.name ?? "newsletter_extraction";
    sent.push({ tier: params.service_tier, at: minutes(), operation: !params.text ? "write" : schema === "newsletter_extraction" ? "read" : "other" });
    const answer = answers(params, sent.length);
    if (answer === REFUSED) throw Object.assign(new Error("Resource unavailable"), { status: 429 });
    if (answer) return { status: "completed", output: [], output_text: answer === true ? reply(params) : answer, usage: { input_tokens: 1, output_tokens: 1 } };
    await wait(options?.timeout ?? 15 * MIN);
    throw new sdk.APIConnectionTimeoutError();
  } };
}
mock.module("openai", () => ({ ...sdk, default: FakeOpenAI }));

const database = await useTestDatabase();
const su = superuserSql(database);
const pushed: string[] = [];
mock.module("../src/pipeline/phase1-ingest", () => ({ runPhase1: async () => ({ failures: [] }) }));
mock.module("../src/push", () => ({
  sendPushNotifications: async () => { pushed.push("briefing"); }, sendFailureNotification: async () => { pushed.push("failure"); },
  sendNewQuestionsNotification: async () => {}, sendCostAlarm: async () => {},
}));
const newsRun = await import("../src/news/run");
/** What the news desks bring; `searchCalls` is what a desk that failed had spent by then. */
let desks: (user: string) => { status: "ran" | "failed"; searchCalls: number } | null = () => null;
mock.module("../src/news/run", () => ({ ...newsRun, runNewsDesk: async (user: string) => {
  const desk = desks(user);
  return !desk ? newsRun.EMPTY_NEWS_DESK : { ...newsRun.EMPTY_NEWS_DESK, desks: [{ desk: "world", stories: 0, ...desk }],
    failures: desk.status === "failed" ? [{ source: "news:world", error: "no answer" }] : [] };
} }));
const { writeBriefings } = await import("../src/pipeline/briefings");

const owner = requireTenantId(BRIDGE_OWNER_ID), reader = requireTenantId(crypto.randomUUID());
await addAccount(database, reader, "reader@example.test");
await su`insert into auth_credentials (user_id, credential_id, rp_id, public_key) values (${reader}, 'cred', 'example.test', 'pk')`;
const MAILS = 10;

async function item(user: string, sourceType: string, sourceName: string, raw: string) {
  await su`insert into raw_items (user_id, run_date, source_type, source_name, message_id, raw_content) values (${user}, ${DAY}, ${sourceType}, ${sourceName}, ${crypto.randomUUID()}, ${raw})`;
}
const spies: { mockRestore(): void }[] = [];
beforeEach(async () => {
  await su`truncate raw_items, extractions, pipeline_runs, daily_reports, source_quality, source_daily_scores cascade`;
  for (let i = 0; i < MAILS; i++) await item(owner, "personal_email", `person${i}@example.test`, `Subject: Letter ${i}\nFrom: Person <person${i}@example.test>\n\nPlease answer.`);
  for (const issue of ["Issue 1", "Issue 2"]) await item(owner, "newsletter", "Example Weekly", `Title: ${issue}\nSource: Example Weekly\nLink: https://example.test/${issue}\n\nLong text`);
  await item(owner, "newsletter", "Muted Weekly", "Title: Never read\nSource: Muted Weekly\n\nText");
  await su`insert into source_quality (user_id, source_name, is_active) values (${owner}, 'Muted Weekly', false)`;
  await item(owner, "calendar", "Google Calendar", JSON.stringify({ id: "e", title: "Dentist", start: `${DAY}T09:30:00+02:00`, end: `${DAY}T10:00:00+02:00`, location: null, description: null, attendees: [], is_all_day: false }));
  await item(reader, "personal_email", "bank@example.test", "Subject: Statement\nFrom: Bank <bank@example.test>\n\nYour statement.");
  skew = 0; startedAt = realNow(); sent = []; pushed.length = 0; desks = () => null;
  spies.push(spyOn(Date, "now").mockImplementation(() => realNow() + skew), spyOn(Bun, "sleep").mockImplementation(wait as typeof Bun.sleep));
  for (const method of ["log", "warn", "error"] as const) spies.push(spyOn(console, method).mockImplementation(() => {}));
});
afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });

const reportOf = async (user: string) => (await su`select full_report from daily_reports where user_id = ${user} and report_date = ${DAY}`)[0]?.full_report as string;
const runsOf = async (user: string) => (await su`select status, failed_step, step_errors from pipeline_runs where user_id = ${user} order by started_at`) as { status: string; failed_step: string | null; step_errors: { step: string }[] | null }[];
/** Everything was read and written by the model. */
async function expectFullReports() {
  for (const user of [owner, reader]) {
    const report = await reportOf(user);
    expect(report).toContain("- Written by the model.");
    expect(report).not.toContain("could not be read");
  }
  expect(await su`select 1 from extractions where ai_failed`).toEqual([]);
  expect(await su`select count(*)::int as n from extractions where user_id = ${owner}`).toEqual([{ n: MAILS + 2 }]);
  expect(pushed).toEqual(["briefing", "briefing"]);
}

test("a model that answers nothing all morning: both accounts get a report in time that names everything that arrived", async () => {
  answers = () => false;
  await writeBriefings(DAY);

  expect(minutes()).toBeLessThan(120);
  const mine = await reportOf(owner), theirs = await reportOf(reader);
  for (let i = 0; i < MAILS; i++) expect(mine).toContain(`**Letter ${i}** from person${i}@example.test.`);
  expect(mine).toContain(`_${MAILS} mails could not be read today`);
  expect(mine).toContain("**Dentist** today at 09:30 to 10:00.");
  expect(mine).toContain("**Example Weekly**: Issue 1");
  expect(mine).not.toContain("Never read");
  expect(theirs).toContain("**Statement** from bank@example.test.");
  expect(pushed).toEqual(["briefing", "briefing"]);

  for (const user of [owner, reader]) {
    const runs = await runsOf(user);
    expect(runs.map((run) => run.status)).toEqual(["failed", "completed"]);
    expect(runs[1]!.step_errors!.map((e) => e.step)).toEqual(expect.arrayContaining(["phase2", "phase5-section1", "phase5-section2"]));
  }
  // Flex was asked in full once, then only now and then whether it is back, and the standard tier once per round: the
  // second account did not wait for either again.
  const reads = sent.filter((call) => call.operation === "read");
  expect(reads.filter((call) => call.tier === "flex").every((call) => call.at <= 16)).toBe(true);
  expect(reads.filter((call) => call.tier === "default")).toHaveLength(8);
  expect(sent.length).toBeLessThan(35);
});

test("a model that stops half-way and answers again later: the second try reads the rest, and nothing is missing from the report", async () => {
  // A request sent during the silence stays stuck, so this also needs one sent after it.
  answers = (_params, asked) => asked <= 9 || minutes() > 48;
  await writeBriefings(DAY);

  expect((await runsOf(owner)).map((run) => run.status)).toEqual(["failed", "completed"]);
  await expectFullReports();
  // Back on the cheap tier as soon as it answers.
  expect(sent.filter((call) => call.at > 48).every((call) => call.tier === "flex")).toBe(true);
});

test("only the cheap tier is silent: once that is clear everything is read and written on the standard tier, in the first round", async () => {
  answers = ({ service_tier }) => service_tier === "default";
  await writeBriefings(DAY);
  await expectFullReports();
  for (const user of [owner, reader]) expect((await runsOf(user)).map((run) => run.status)).toEqual(["completed"]);
  // Two silent requests one after the other on flex, then no more waiting.
  expect(minutes()).toBeLessThan(33);
  expect(sent.filter((call) => call.tier === "flex").every((call) => call.at <= 16)).toBe(true);
});

test("a cheap tier that refuses at once is asked for half an hour before anything is read on the standard tier", async () => {
  answers = ({ service_tier }) => service_tier === "default" || REFUSED;
  await writeBriefings(DAY);
  await expectFullReports();
  for (const user of [owner, reader]) expect((await runsOf(user)).map((run) => run.failed_step)).toEqual(["phase2", null]);
  const first = sent.find((call) => call.tier === "default")!.at;
  expect(first).toBeGreaterThan(28);
  expect(minutes()).toBeLessThan(60);
});

test("news desks that could not start get the second round once the cheap tier is back, one that had searched does not", async () => {
  answers = ({ service_tier }) => service_tier === "default" || minutes() > 40;
  let tries = 0;
  desks = (user) => user === reader ? { status: "failed", searchCalls: 3 } : { status: ++tries === 1 ? "failed" : "ran", searchCalls: 0 };
  await writeBriefings(DAY);
  await expectFullReports();
  expect((await runsOf(owner)).map((run) => run.failed_step)).toEqual(["news", null]);
  expect((await runsOf(reader)).map((run) => run.failed_step)).toEqual([null]);
  expect(tries).toBe(2);
  // Nothing was read twice.
  expect(sent.filter((call) => call.operation === "read" && call.at > 31)).toEqual([]);
});

test("one mail that cannot be read is named, and an unread newsletter does not count for or against its source", async () => {
  answers = ({ input }) => input.includes("Letter 4") || input.includes("Issue 2") ? "not JSON" : true;
  await writeBriefings(DAY);
  const report = await reportOf(owner);
  expect((await runsOf(owner)).map((run) => run.status)).toEqual(["completed"]);
  expect(report).toContain("_1 mail could not be read today, so only sender and subject are listed._\n\n- **Letter 4** from person4@example.test.");
  expect(report).toContain("- **Example Weekly**: Issue 2");
  expect(report).not.toContain("Letter 5");
  const [score] = await su`select items_received, items_included, include_rate from source_daily_scores where source_name = 'Example Weekly'`;
  expect(score).toMatchObject({ items_received: 1 });
  expect(score.include_rate).toBeLessThanOrEqual(1);
});
