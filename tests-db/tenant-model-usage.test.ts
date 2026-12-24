// Real tenant runner + restricted role + durable receipts + fake SDK. No request leaves Prenix.
import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { sql as drizzleSql } from "drizzle-orm";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";
import { requireTenantId } from "../src/db/tenant-id";
import type { RunProviderUsage } from "../src/usage/run-provider-meter";
import { createTenantAppRole } from "./fixtures/tenant-app-role";

const db = await createLegacyDatabase(process.env.PIDRA_TEST_DATABASE_URL ?? "");
afterAll(db.close);
const a = requireTenantId(crypto.randomUUID()), b = requireTenantId(crypto.randomUUID());
const owner = {id:a,email:"model-alpha@example.test"};
const files = await readMigrations();
await runMigrations(db.sql,files,{through:1});
await db.sql`INSERT INTO users(id,email,email_verified_at,role) VALUES (${a},${owner.email},now(),'admin')`;
await runMigrations(db.sql,files,{through:8,owner,enforce:true,sessionRoles:await makeFixtureSessionRoles(db.sql)});
await db.sql`INSERT INTO users(id,email,email_verified_at) VALUES (${b},'model-beta@example.test',now())`;
const role = await createTenantAppRole(db,{
  pipeline_runs:["SELECT","INSERT","UPDATE"], pipeline_run_steps:["SELECT","INSERT","UPDATE"],
  daily_reports:["SELECT","INSERT","UPDATE"], run_provider_attempts:["SELECT","INSERT","UPDATE"],
});
process.env.DATABASE_URL = role.url;
process.env.OPENAI_API_KEY = "synthetic-tenant-model";

const enteredA = Promise.withResolvers<void>();
const releaseA = Promise.withResolvers<void>();
const enteringLedgerFailure = Promise.withResolvers<void>();
const releaseLedgerFailure = Promise.withResolvers<void>();
const calls = new Map<string, number>();
const receivedOptions: unknown[] = [];
class FakeOpenAI {
  responses = {
    create: async (params: { input:string }, options?: unknown) => {
      receivedOptions.push(options);
      const signature = params.input.includes("azure-extract") ? "ALPHA_EXTRACT"
        : params.input === "azure-write" ? "ALPHA_WRITE" : params.input === "copper-write" ? "BETA_WRITE"
          : params.input === "fixture-ledger-failure" ? "LEDGER_FAILURE" : "unexpected";
      const call = (calls.get(signature) ?? 0) + 1;
      calls.set(signature,call);
      if (signature === "ALPHA_EXTRACT" && call === 1) {
        enteredA.resolve();
        await releaseA.promise;
        return {status:"incomplete",incomplete_details:{reason:"max_output_tokens"},
          service_tier:"flex",usage:{input_tokens:101,output_tokens:7,input_tokens_details:{cached_tokens:12}}};
      }
      if (signature === "ALPHA_EXTRACT") {
        return {status:"completed",output_text:'{"value":1}',service_tier:"flex",
          usage:{input_tokens:102,output_tokens:8,input_tokens_details:{cached_tokens:13}}};
      }
      if (signature === "ALPHA_WRITE" && call === 1) {
        throw Object.assign(new Error("fixture private provider detail"),{status:429});
      }
      if (signature === "ALPHA_WRITE") {
        return {status:"completed",output_text:"fixture alpha report",service_tier:"default",
          usage:{input_tokens:111,output_tokens:23,input_tokens_details:{cached_tokens:0}}};
      }
      if (signature === "BETA_WRITE" && call === 1) {
        return {status:"completed",output_text:"fixture beta report"}; // provider omitted usage
      }
      if (signature === "BETA_WRITE") throw Object.assign(new Error("fixture hard failure detail"),{status:400});
      if (signature === "LEDGER_FAILURE" && call === 1) {
        enteringLedgerFailure.resolve();
        await releaseLedgerFailure.promise;
        return {status:"completed",output_text:"fixture response but receipt cannot settle",
          service_tier:"flex",usage:{input_tokens:7,output_tokens:3}};
      }
      throw new Error("unexpected synthetic provider call");
    },
  };
}
const sdk = await import("openai");
mock.module("openai",() => ({...sdk,default:FakeOpenAI}));
const { extractJson,synthesize } = await import("../src/ai/openai");
const { runTenantBriefing } = await import("../src/pipeline/tenant-runner");
const { createRunProviderUsage } = await import("../src/usage/run-provider-meter");
const { withPipelineUser } = await import("../src/db/tenant");

const draft = (markdown:string) => ({
  markdown,summary:"fixture summary",itemCount:0,included:0,tokensIn:0,tokensOut:0,
  aiCalls:0,webSearches:0,questionGateFired:false,
});
const scopes = new Map<string,RunProviderUsage>();

test("real job boundary meters all SDK attempts and reported tokens, independently for two accounts", async () => {
  const sleep = spyOn(Bun,"sleep").mockImplementation((async () => {}) as typeof Bun.sleep);
  const alpha = runTenantBriefing(a,"2095-08-24",async (owner,_,scope) => {
    scopes.set(owner,scope);
    expect(await extractJson("fixture hidden prompt alpha","azure-extract",{attemptMeter:scope.model})).toEqual({value:1});
    const value = await synthesize("fixture private system alpha","azure-write",{attemptMeter:scope.model});
    return draft(value.text);
  });
  try {
    await enteredA.promise;
    expect(await db.sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename=${role.role}
      AND state='idle in transaction'`).toEqual([{n:0}]);
    await expect(runTenantBriefing(b,"2095-08-24",async (owner,_,scope) => {
      scopes.set(owner,scope);
      const value = await synthesize("fixture private system beta","copper-write",{attemptMeter:scope.model});
      expect(value.text).toBe("fixture beta report");
      await synthesize("fixture private system beta","copper-write",{attemptMeter:scope.model});
      return draft(value.text);
    })).rejects.toThrow("Briefing generation failed");
    releaseA.resolve();
    expect(await alpha).toBe("completed");

    const rows = (user: string) => db.sql`
      SELECT a.operation,a.status,a.requested_tier,a.reported_tier,a.http_status,a.tokens_in,a.tokens_out,a.cached_input_tokens
      FROM run_provider_attempts a JOIN pipeline_runs r ON r.user_id=a.user_id AND r.id=a.run_id
      WHERE a.user_id=${user} AND a.provider='openai' ORDER BY a.started_at,a.id`;
    expect(await rows(a)).toEqual([
      {operation:"extraction",status:"succeeded",requested_tier:"flex",reported_tier:"flex",http_status:null,tokens_in:101,tokens_out:7,cached_input_tokens:12},
      {operation:"extraction",status:"succeeded",requested_tier:"flex",reported_tier:"flex",http_status:null,tokens_in:102,tokens_out:8,cached_input_tokens:13},
      {operation:"synthesis",status:"failed",requested_tier:"flex",reported_tier:null,http_status:429,tokens_in:null,tokens_out:null,cached_input_tokens:null},
      {operation:"synthesis",status:"succeeded",requested_tier:"flex",reported_tier:"default",http_status:null,tokens_in:111,tokens_out:23,cached_input_tokens:0},
    ]);
    expect(await rows(b)).toEqual([
      {operation:"synthesis",status:"succeeded",requested_tier:"flex",reported_tier:null,http_status:null,tokens_in:null,tokens_out:null,cached_input_tokens:null},
      {operation:"synthesis",status:"failed",requested_tier:"flex",reported_tier:null,http_status:400,tokens_in:null,tokens_out:null,cached_input_tokens:null},
    ]);
    expect(receivedOptions).toEqual(Array.from({length:6},()=>({maxRetries:0})));
    expect(calls.get("ALPHA_WRITE")).toBe(2);
    expect(calls.get("BETA_WRITE")).toBe(2);
    const stored = JSON.stringify(await db.sql`SELECT * FROM run_provider_attempts`);
    expect(stored).not.toContain("fixture private");
    expect(stored).not.toContain("azure-extract");
    expect(stored).not.toContain("synthetic-tenant-model");

    expect(await withPipelineUser(a,(tx) => tx.execute(drizzleSql`SELECT DISTINCT user_id FROM run_provider_attempts`)))
      .toEqual([{user_id:a}]);
    expect(await withPipelineUser(b,(tx) => tx.execute(drizzleSql`SELECT DISTINCT user_id FROM run_provider_attempts`)))
      .toEqual([{user_id:b}]);

    // Neither the old trusted meter nor an artificially incorrect owner/run pairing may dispatch.
    const [completed] = await db.sql`SELECT id FROM pipeline_runs WHERE user_id=${a}`;
    const wrong = createRunProviderUsage(b,completed.id);
    expect(scopes.has(a)).toBe(true);
    for (const scope of [wrong,scopes.get(a)!]) {
      await expect(synthesize("fixture","azure-write",{attemptMeter:scope.model}))
        .rejects.toThrow("A running account job is required");
    }
    expect(receivedOptions).toHaveLength(6);
  } finally {
    releaseA.resolve();
    await Promise.allSettled([alpha]);
    sleep.mockRestore();
  }
},15_000);

test("a recording failure after provider response keeps an unknown receipt and does not resend", async () => {
  const run = runTenantBriefing(b,"2095-08-25",async (_,__,usage) => {
    const value = await synthesize("fixture","fixture-ledger-failure",{attemptMeter:usage.model});
    return draft(value.text);
  });
  try {
    expect(await Promise.race([enteringLedgerFailure.promise.then(() => true), Bun.sleep(3000).then(() => false)]))
      .toBe(true);
    await db.sql.unsafe(`REVOKE UPDATE ON public.run_provider_attempts FROM ${role.role}`);
    releaseLedgerFailure.resolve();
    await expect(run).rejects.toThrow("Briefing generation failed");
    expect(calls.get("LEDGER_FAILURE")).toBe(1);
    expect(await db.sql`
      SELECT a.status,a.tokens_in,a.http_status,r.status AS run_status
      FROM run_provider_attempts a JOIN pipeline_runs r ON r.user_id=a.user_id AND r.id=a.run_id
      WHERE a.user_id=${b} AND r.run_date='2095-08-25'`)
      .toEqual([{status:"started",tokens_in:null,http_status:null,run_status:"failed"}]);
  } finally {
    releaseLedgerFailure.resolve();
    await Promise.allSettled([run]);
    await db.sql.unsafe(`GRANT UPDATE ON public.run_provider_attempts TO ${role.role}`);
  }
},10_000);
