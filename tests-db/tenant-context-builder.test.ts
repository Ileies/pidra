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
const app = await createTenantAppRole(db, {
  context_builder_runs: ["SELECT","INSERT","UPDATE"],
  context_builder_indexed_items: ["SELECT"],
  context_corrections: ["SELECT"],
});
process.env.DATABASE_URL = app.url;

const harvest = await import("../context-builder/tenant-tracking");
const { loadTenantLongTermContext, shareTenantLongTermContext } = await import("../src/pipeline/long-term-context");
const now = "2030-01-03T01:00:00Z";
const doc = (s: string) => ({
  fullContext: [1,2,3,4,5].map((n) => "# " + n + ". " + s + " / " + n).join("\n"),
  generatedAt: now, date: now.slice(0,10), contacts: "", tasks: "", keep: "", github: "",
});

test("resuming and finishing one Context Builder run never sees or changes the other", async () => {
  const runA = await harvest.startTenantHarvest(a,"full");
  const runB = await harvest.startTenantHarvest(b,"update");
  expect(await harvest.getTenantResumableHarvest(a)).toEqual({id:runA,mode:"full"});
  expect(await harvest.getTenantResumableHarvest(b)).toEqual({id:runB,mode:"update"});
  expect(await harvest.completeTenantHarvest(b,runA,doc("foreign write"),12)).toBe(false);
  await expect(harvest.completeTenantHarvest(a,runA,{...doc("missing"),fullContext:"# 1. Incomplete"},1))
    .rejects.toThrow("missing required headings");
  expect(await harvest.completeTenantHarvest(a,runA,doc("alpha only"),5)).toBe(true);
  expect(await harvest.completeTenantHarvest(a,runA,doc("late rewrite"),7)).toBe(false);
  expect(await harvest.getTenantResumableHarvest(a)).toBeNull();
  expect((await loadTenantLongTermContext(b)).problem).toBe("no completed Context Builder run");
  expect(await harvest.completeTenantHarvest(b,runB,doc("beta only"),6)).toBe(true);

  await db.sql.unsafe("INSERT INTO context_corrections (user_id,target_kind,target_key,operation,statement) "
    + "VALUES ($1,'document','section 2','complement','alpha correction'),($2,'document','section 2','complement','beta correction')",[a,b]);
  const [ours,theirs] = await Promise.all([shareTenantLongTermContext(a)(),shareTenantLongTermContext(b)()]);
  expect(ours.personalSections).toContain("alpha only");
  expect(ours.personalSections).not.toContain("beta only");
  expect(theirs.personalSections).toContain("beta only");
  expect(ours.corrections.map((c) => c.statement)).toEqual(["alpha correction"]);
  expect(theirs.corrections.map((c) => c.statement)).toEqual(["beta correction"]);
});

test("the same source can index the same upstream item separately for each owner", async () => {
  await db.sql.unsafe("INSERT INTO context_builder_indexed_items (user_id,source,item_id) "
    + "VALUES ($1,'email','same'),($2,'email','same'),($1,'email','alpha'),($2,'keep','separate')",[a,b]);
  expect(await harvest.getTenantHarvestSkipSet(a,"email")).toEqual(new Set(["same","alpha"]));
  expect(await harvest.getTenantHarvestSkipSet(b,"email")).toEqual(new Set(["same"]));
  expect(await harvest.getTenantHarvestSkipSet(a,"keep")).toEqual(new Set());
});
