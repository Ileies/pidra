// Transfers no real inbox or index. Both readers use the deployed PostgreSQL lookup shape.
import { afterAll, expect, test } from "bun:test";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { requireTenantId } from "../src/db/tenant-id";
import { createTenantAppRole } from "./fixtures/tenant-app-role";

const rawUrl = process.env.PIDRA_TEST_DATABASE_URL;
if (!rawUrl) throw new Error("Run with bun run test:db");
const db = await createLegacyDatabase(rawUrl);
afterAll(db.close);
const a = requireTenantId(crypto.randomUUID());
const b = requireTenantId(crypto.randomUUID());
const owner = {id:a,email:"alpha@example.test"};
const migrations = await readMigrations();
await runMigrations(db.sql,migrations,{through:1});
await db.sql.unsafe("INSERT INTO users (id,email,email_verified_at,role,status) VALUES ($1,$2,now(),'admin','active')",[a,owner.email]);
await runMigrations(db.sql,migrations,{through:4,owner,enforce:true});
await db.sql.unsafe("INSERT INTO users (id,email) VALUES ($1,'beta@example.test')",[b]);
// The one later migration the run rows need; the rest of the chain is irrelevant here.
await db.sql.unsafe(await Bun.file(new URL("../migrations/0021_context_builder_progress.sql", import.meta.url)).text());
const app = await createTenantAppRole(db, {
  context_builder_runs: ["SELECT","INSERT","UPDATE"],
  context_builder_indexed_items: ["SELECT"],
  context_corrections: ["SELECT"],
});
process.env.DATABASE_URL = app.url;

const harvest = await import("../context-builder/run-tracking");
const { loadLongTermContext, shareLongTermContext } = await import("../src/pipeline/long-term-context");
const now = "2030-01-03T01:00:00Z";
const complete = (user: typeof a, id: string, document: Parameters<typeof harvest.finalizeRun>[2]["document"], itemsIndexed: number) =>
  harvest.finalizeRun(user, id, { itemsIndexed, document, tokens: { tokensIn: 900, tokensOut: 90 } });
const doc = (s: string) => ({
  fullContext: [1,2,3,4,5].map((n) => "# " + n + ". " + s + " / " + n).join("\n"),
  generatedAt: now, date: now.slice(0,10), contacts: "", tasks: "", keep: "", github: "",
});

test("resuming and finishing one Context Builder run never sees or changes the other", async () => {
  const runA = await harvest.createRun(a,"full");
  const runB = await harvest.createRun(b,"update");
  expect(await harvest.getResumableRun(a)).toEqual({id:runA,mode:"full",tokensIn:0,tokensOut:0});
  expect(await harvest.getResumableRun(b)).toEqual({id:runB,mode:"update",tokensIn:0,tokensOut:0});
  expect(await complete(b,runA,doc("foreign write"),12)).toBe(false);
  await expect(complete(a,runA,{...doc("missing"),fullContext:"# 1. Incomplete"},1))
    .rejects.toThrow("missing required headings");
  expect(await complete(a,runA,doc("alpha only"),5)).toBe(true);
  expect(await complete(a,runA,doc("late rewrite"),7)).toBe(false);
  expect(await harvest.getResumableRun(a)).toBeNull();
  expect((await loadLongTermContext(b)).problem).toBe("no completed Context Builder run");
  expect(await complete(b,runB,doc("beta only"),6)).toBe(true);

  await db.sql.unsafe("INSERT INTO context_corrections (user_id,target_kind,target_key,operation,statement) "
    + "VALUES ($1,'document','section 2','complement','alpha correction'),($2,'document','section 2','complement','beta correction')",[a,b]);
  const [ours,theirs] = await Promise.all([shareLongTermContext(a)(),shareLongTermContext(b)()]);
  expect(ours.personalSections).toContain("alpha only");
  expect(ours.personalSections).not.toContain("beta only");
  expect(theirs.personalSections).toContain("beta only");
  expect(ours.corrections.map((c) => c.statement)).toEqual(["alpha correction"]);
  expect(theirs.corrections.map((c) => c.statement)).toEqual(["beta correction"]);
});

test("progress and errors live on the run's own row, and a finished run keeps no progress", async () => {
  const { bindRun } = await import("../context-builder/run-state");
  const { makeInitialCheckpoint, saveCheckpoint } = await import("../context-builder/checkpoint");
  const { loadErrors, logError } = await import("../context-builder/errors");
  const row = async (id: string) => (await db.sql.unsafe("SELECT progress, error_log FROM context_builder_runs WHERE id = $1",[id]))[0] as any;
  const runA = await harvest.createRun(a,"update");
  const runB = await harvest.createRun(b,"update");
  const state = makeInitialCheckpoint("cb-test","update");

  bindRun(null);
  await loadErrors(null);
  await saveCheckpoint(state);
  await logError("keep", new Error("before a run exists"));
  expect(await row(runA)).toEqual({ progress: null, error_log: null });

  bindRun({ user: a, runId: runA });
  await loadErrors({ user: a, runId: runA });
  state.phases.email.processed = 3;
  await saveCheckpoint(state);
  await Promise.all([logError("keep", new Error("bad\u0000byte")), logError("tasks", new Error("second"), "t1")]);
  expect((await row(runA)).progress.phases.email.processed).toBe(3);
  expect((await row(runA)).error_log.map((e: any) => [e.source, e.itemId])).toEqual([["keep", undefined], ["tasks", "t1"]]);
  expect(await row(runB)).toEqual({ progress: null, error_log: null });

  // A resume picks up the errors recorded so far; another account's row is out of reach.
  expect(await loadErrors({ user: a, runId: runA })).toHaveLength(2);
  expect(await loadErrors({ user: b, runId: runA })).toEqual([]);
  await harvest.saveRunProgress(b, runA, makeInitialCheckpoint("foreign","full"));
  expect((await row(runA)).progress.runId).toBe("cb-test");

  expect(await complete(a,runA,doc("done"),1)).toBe(true);
  await saveCheckpoint(state);
  expect((await row(runA)).progress).toBeNull();
  expect((await row(runA)).error_log).toHaveLength(2);
  bindRun(null);
});

test("a build's tokens stay on its row: a dead one keeps what it spent, a resumed one goes on, the next account starts at 0", async () => {
  const { bindRun } = await import("../context-builder/run-state");
  const { makeInitialCheckpoint, saveCheckpoint } = await import("../context-builder/checkpoint");
  const { addSonnetTokens, getTokens, startTokens } = await import("../context-builder/progress");
  const spent = async (id: string) => (await db.sql.unsafe("SELECT sonnet_tokens_in AS i, sonnet_tokens_out AS o FROM context_builder_runs WHERE id = $1",[id]))[0];
  const runA = await harvest.createRun(a,"full");
  bindRun({ user: a, runId: runA });
  startTokens();
  addSonnetTokens(500, 50);
  await saveCheckpoint({ ...makeInitialCheckpoint("cb-dies","full"), openaiTokensIn: getTokens().tokensIn, openaiTokensOut: getTokens().tokensOut });
  expect(await spent(runA)).toEqual({ i: 500, o: 50 });

  const resumed = (await harvest.getResumableRun(a))!;
  expect(resumed).toMatchObject({ id: runA, tokensIn: 500, tokensOut: 50 });
  startTokens(resumed);
  addSonnetTokens(100, 10);
  expect(getTokens()).toEqual({ tokensIn: 600, tokensOut: 60 });
  expect(await complete(a,runA,doc("finished"),1)).toBe(true);
  expect(await spent(runA)).toEqual({ i: 900, o: 90 });

  startTokens();
  expect(getTokens()).toEqual({ tokensIn: 0, tokensOut: 0 });
  bindRun(null);
});

test("the same source can index the same upstream item separately for each owner", async () => {
  await db.sql.unsafe("INSERT INTO context_builder_indexed_items (user_id,source,item_id) "
    + "VALUES ($1,'email','same'),($2,'email','same'),($1,'email','alpha'),($2,'keep','separate')",[a,b]);
  expect(await harvest.getSkipSet(a,"email")).toEqual(new Set(["same","alpha"]));
  expect(await harvest.getSkipSet(b,"email")).toEqual(new Set(["same"]));
  expect(await harvest.getSkipSet(a,"keep")).toEqual(new Set());
});
