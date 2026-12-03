// Same date across accounts: exercise the exact migrated Postgres keys, role, RLS and report stores.
import { afterAll, expect, test } from "bun:test";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { setPrivateEnv } from "./fixtures/dashboard";
import { createTenantAppRole } from "./fixtures/tenant-app-role";
import { requireTenantId } from "../src/db/tenant-id";

const adminUrl = process.env.PIDRA_TEST_DATABASE_URL;
if (!adminUrl) throw new Error("Run with bun run test:db");
const database = await createLegacyDatabase(adminUrl);
afterAll(database.close);
const migrations = await readMigrations();
const first = requireTenantId(crypto.randomUUID());
const second = requireTenantId(crypto.randomUUID());
const owner = { id: first, email: "alpha@example.test" };
const date = "2030-01-03";

await runMigrations(database.sql, migrations, { through: 1 });
await database.sql.unsafe(
  "INSERT INTO users (id,email,email_verified_at,role,status) VALUES ($1,$2,now(),'admin','active')", [first, owner.email],
);
await database.sql.unsafe("INSERT INTO daily_reports (report_date,full_report) VALUES ($1, 'owner archive')", [date]);
await runMigrations(database.sql, migrations, { through: 4, owner, enforce: true });
await database.sql.unsafe("INSERT INTO users (id,email) VALUES ($1, 'beta@example.test')", [second]);
const { role, url } = await createTenantAppRole(database, { daily_reports: ["SELECT", "INSERT", "UPDATE"], pipeline_runs: ["SELECT", "INSERT", "UPDATE"], notes: ["SELECT"], note_loads: ["INSERT"], pipeline_run_steps: ["SELECT", "INSERT", "UPDATE"], extractions:["SELECT","UPDATE"], raw_items:["SELECT"] });
process.env.DATABASE_URL = url;
setPrivateEnv();

const { loadTenantBriefing } = await import("../dashboard/src/lib/server/tenantBriefing");
const { getTenantReport, publishTenantReport } = await import("../src/pipeline/tenant-report-store");
const { beginTenantRun } = await import("../src/pipeline/tenant-run-store");
const draft = { date, markdown: "reader two", summary: "reader two",
  itemCount: 1, included: 1, tokensIn: 123, tokensOut: 19, aiCalls: 1,
  webSearches: 0, questionGateFired: false };

test("historic briefing stays private and another account can generate and refresh the same calendar date", async () => {
  expect((await getTenantReport(first, date))?.fullReport).toBe("owner archive");
  expect(await getTenantReport(second, date)).toBeNull();
  const run = await beginTenantRun(second, date);
  if (!run) throw new Error("missing synthetic run");
  expect(await publishTenantReport(first, run, draft, 50)).toBe(false);
  expect(await publishTenantReport(second, run, draft, 50)).toBe(true);
  expect(await publishTenantReport(second, run, {...draft, markdown: "late retry"}, 60)).toBe(false);
  const written = await getTenantReport(second, date);
  expect(written?.fullReport).toBe("reader two");
  expect(written?.fullReport).not.toContain("owner archive");
  const next = await beginTenantRun(second, date);
  if (!next) throw new Error("missing retry run");
  expect(await publishTenantReport(second, next, { ...draft, markdown: "reader two refreshed" }, 70)).toBe(true);
  expect((await getTenantReport(second, date))?.id).toBe(written?.id);
  expect((await getTenantReport(second, date))?.fullReport).toBe("reader two refreshed");
  expect((await getTenantReport(first, date))?.fullReport).toBe("owner archive");
});

test("tenant briefing flow prevents overlap and releases DB connections before drafting", async () => {
  const { runTenantBriefing } = await import("../src/pipeline/tenant-runner");
  const { recordAiCall, recordUsage } = await import("../src/util/trace");
  const waiting = Promise.withResolvers<void>();
  const provider = Promise.withResolvers<void>();
  const nextDate = "2030-01-04";
  let observed = "";
  const one = runTenantBriefing(first, nextDate, async (tenant, localDate) => {
    observed = tenant + "/" + localDate;
    waiting.resolve();
    await provider.promise;
    recordAiCall();
    recordUsage(12, 4);
    return { ...draft, markdown: "synthetic alpha briefing" };
  });
  await waiting.promise;
  try {
    expect(observed).toBe(first + "/" + nextDate);
    // pg_stat_activity can lag a just-committed transaction by a moment under load: poll, don't sample once.
    let open = -1;
    for (let attempt = 0; attempt < 20 && open !== 0; attempt++) {
      if (attempt) await Bun.sleep(50);
      [{ n: open }] = await database.sql.unsafe(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename=$1 AND xact_start IS NOT NULL", [role],
      );
    }
    expect(open).toBe(0);
    expect(await runTenantBriefing(first, nextDate, async () => { throw new Error("duplicate drafted"); })).toBe("already_running");
    expect(await runTenantBriefing(second, nextDate, async () => ({ ...draft, markdown: "synthetic beta briefing" }))).toBe("completed");
    expect((await getTenantReport(second, nextDate))?.fullReport).toBe("synthetic beta briefing");
    expect(await loadTenantBriefing(first, nextDate)).toBeNull();
  } finally { provider.resolve(); }
  expect(await one).toBe("completed");
  expect(await loadTenantBriefing(first, nextDate)).toMatchObject({
    report_date: nextDate, full_report: "synthetic alpha briefing",
  });
  expect(await loadTenantBriefing(second, nextDate)).toMatchObject({
    report_date: nextDate, full_report: "synthetic beta briefing",
  });
  const steps = await database.sql.unsafe(
    "SELECT s.user_id, s.status, s.tokens_in, s.tokens_out, s.ai_calls FROM pipeline_run_steps s "
    + "JOIN pipeline_runs r ON r.id=s.run_id WHERE r.run_date=$1 AND s.step='draft'", [nextDate],
  );
  expect(steps.find((s) => s.user_id === first)).toEqual({ user_id:first, status:"ok", tokens_in:12, tokens_out:4, ai_calls:1 });
  expect(steps.find((s) => s.user_id === second)).toEqual({ user_id:second, status:"ok", tokens_in:0, tokens_out:0, ai_calls:0 });
});

test("failed draft does not publish private content or block a new run", async () => {
  const { runTenantBriefing } = await import("../src/pipeline/tenant-runner");
  const errorDate = "2030-01-05";
  await expect(runTenantBriefing(first, errorDate, async () => {
    throw new Error("synthetic private content was included in provider exception");
  })).rejects.toThrow("Briefing generation failed");
  const [failure] = await database.sql.unsafe("SELECT status, failed_step, step_errors FROM pipeline_runs WHERE run_date=$1", [errorDate]);
  expect(failure).toEqual({ status: "failed", failed_step: "briefing", step_errors: null });
  expect(await getTenantReport(first, errorDate)).toBeNull();
  expect(await runTenantBriefing(first, errorDate, async () => draft)).toBe("completed");
});

test("the two drafting stages consume only live and matching notes from their own account", async () => {
  const today = "2030-01-06";
  for (const [user, text, expiry] of [
    [first, "alpha rule", null], [second, "beta rule", null], [first, "expired rule", "2030-01-05"],
  ]) {
    await database.sql.unsafe("INSERT INTO notes (user_id,content,scope,expires_at) VALUES ($1,$2,'personal',$3)", [user,text,expiry]);
  }
  await database.sql.unsafe("INSERT INTO notes (user_id,content,scope,applies_to) VALUES ($1,'target only','personal',$2::text::jsonb)",
    [first, JSON.stringify({ senders: ["fixture@example.test"] })]);
  const { selectTenantNotes } = await import("../src/notes/select");
  const { runTenantBriefing } = await import("../src/pipeline/tenant-runner");
  const build = async (tenant: typeof first, date: string) => {
    const notes = await selectTenantNotes(tenant, "section2", date);
    return { ...draft, markdown: notes.map((n) => n.content).join("\n") };
  };
  expect(await Promise.all([runTenantBriefing(first, today, build),runTenantBriefing(second, today, build)]))
    .toEqual(["completed","completed"]);
  expect((await loadTenantBriefing(first, today))?.full_report).toBe("alpha rule");
  expect((await loadTenantBriefing(second, today))?.full_report).toBe("beta rule");
  const [counts] = await database.sql.unsafe(
    "SELECT count(DISTINCT user_id)::int AS users, count(*)::int AS notes FROM note_loads WHERE run_date=$1", [today],
  );
  expect(counts).toEqual({ users: 2, notes: 2 });
});

test("100 synthetic pilot accounts can each issue and read a private same-day briefing", async () => {
  const { runTenantBriefing } = await import("../src/pipeline/tenant-runner");
  const accountIds = Array.from({ length: 100 }, () => requireTenantId(crypto.randomUUID()));
  await database.sql.unsafe(
    "INSERT INTO users (id,email) SELECT (x->>'id')::uuid, x->>'email' FROM jsonb_array_elements($1::text::jsonb) x",
    [JSON.stringify(accountIds.map((id, i) => ({ id, email: "pilot-" + i + "@example.test" })))],
  );
  const today = "2030-01-07";
  const providerCalls = new Set<typeof first>();
  const all = await Promise.all(accountIds.map(async (id, index) => {
    const expected = "synthetic cohort briefing " + index;
    const state = await runTenantBriefing(id, today, async (caller) => {
      providerCalls.add(caller);
      return { ...draft, markdown: expected };
    });
    const row = await loadTenantBriefing(id, today);
    return state === "completed" && row?.full_report === expected;
  }));
  expect(all.every(Boolean)).toBe(true);
  expect(providerCalls.size).toBe(100);
  expect(await loadTenantBriefing(first, today)).toBeNull();
}, 15_000);

test("private citation publication rolls back a forged cross-account selection, then commits own flags with the report", async () => {
  const selectedDate = "2030-01-08";
  const attempts = [];
  for (const user of [first,second]) {
    const [raw] = await database.sql`INSERT INTO raw_items(user_id,run_date,source_type) VALUES
      (${user},${selectedDate},'newsletter') RETURNING id`;
    const [row] = await database.sql`INSERT INTO extractions(user_id,run_date,raw_item_id,gate_passed,ai_failed,included_in_report)
      VALUES (${user},${selectedDate},${raw.id},true,false,false) RETURNING id`;
    attempts.push(row.id as string);
  }
  const [own,foreign] = attempts;
  const run = await beginTenantRun(first,selectedDate);
  if (!run) throw new Error("missing local run");
  const markdown = `## Intelligence Briefing

- private synthetic item <!--refs:${own},${foreign}-->`;
  const selected = { ...draft, date:selectedDate, markdown, privateSelection:{
    consideredIds:[own,foreign],citedIds:[own],sentNewsletterIds:[own],
  }};
  await expect(publishTenantReport(first,run,selected,100)).rejects.toThrow("changed before publication");
  expect(await getTenantReport(first,selectedDate)).toBeNull();
  expect(await database.sql`SELECT status FROM pipeline_runs WHERE id=${run}`).toEqual([{status:"running"}]);
  expect(await database.sql`SELECT included_in_report FROM extractions WHERE run_date=${selectedDate}`)
    .toEqual([{included_in_report:false},{included_in_report:false}]);

  expect(await publishTenantReport(first,run,{...selected,privateSelection:{
    ...selected.privateSelection,consideredIds:[own],
  }},150)).toBe(true);
  const report = await getTenantReport(first,selectedDate);
  expect(report?.fullReport).toContain(own);
  expect(report?.fullReport).not.toContain(foreign);
  expect(await database.sql`SELECT user_id,included_in_report,synthesis_handoff FROM extractions WHERE run_date=${selectedDate}`)
    .toEqual(expect.arrayContaining([
      {user_id:first,included_in_report:true,synthesis_handoff:"sent"},
      {user_id:second,included_in_report:false,synthesis_handoff:null},
    ]));
});
