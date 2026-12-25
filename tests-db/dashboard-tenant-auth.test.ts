// Exercise the real dashboard auth-management boundary on the contract schema, without active routes.
import { afterAll, expect, test } from "bun:test";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { requireTenantId } from "../src/db/tenant-id";
import { setPrivateEnv } from "./fixtures/dashboard";
import { createTenantAppRole } from "./fixtures/tenant-app-role";

const adminUrl = process.env.PIDRA_TEST_DATABASE_URL;
if (!adminUrl) throw new Error("Run with bun run test:db");
const database = await createLegacyDatabase(adminUrl);
afterAll(database.close);
const tenantA = requireTenantId(crypto.randomUUID());
const tenantB = requireTenantId(crypto.randomUUID());
const suspended = requireTenantId(crypto.randomUUID());
const unverified = requireTenantId(crypto.randomUUID());
const owner = { id: tenantA, email: "alpha@example.test" };
const migrations = await readMigrations();
await runMigrations(database.sql, migrations, { through: 1 });
await database.sql.unsafe(
  "INSERT INTO users (id,email,email_verified_at,role,status) VALUES ($1,$2,now(),'admin','active')", [tenantA, owner.email],
);
await runMigrations(database.sql, migrations, { through: 4, owner, enforce: true });
await database.sql.unsafe("INSERT INTO users (id,email,email_verified_at,status) "
  + "VALUES ($1,'beta@example.test',now(),'active'), ($2,'paused@example.test',now(),'suspended'), ($3,'pending@example.test',NULL,'active')",
  [tenantB,suspended,unverified]);
const fixture = await createTenantAppRole(database, {
  users: ["SELECT"], auth_credentials: ["SELECT", "UPDATE"], auth_pin: ["SELECT", "INSERT", "UPDATE"],
  auth_sessions: ["SELECT", "INSERT", "DELETE"], daily_reports: ["SELECT"], notes: ["SELECT"],
  note_revisions: ["SELECT"], note_loads: ["SELECT"], extractions: ["SELECT"], raw_items: ["SELECT"],
  context_builder_runs: ["SELECT"], context_builder_indexed_items: ["SELECT"], active_topics: ["SELECT"],
  context_corrections: ["SELECT"], contacts: ["SELECT"], pipeline_runs: ["SELECT"],
  report_actions: ["SELECT"], notification_reads: ["SELECT"], feedback_events: ["SELECT"],
});
process.env.DATABASE_URL = fixture.url;
setPrivateEnv();

const auth = await import("../dashboard/src/lib/server/auth");
const { hashToken } = await import("../dashboard/src/lib/server/session-token");

test("passkey lists and counters stay in the original account and relying party", async () => {
  await database.sql.unsafe("INSERT INTO auth_credentials (user_id, credential_id,rp_id,public_key,counter) "
    + "VALUES ($1,'key-a','fixture.example','a',2), ($1,'other-a','different.example','aa',20), ($2,'key-b','fixture.example','b',3)",
    [tenantA,tenantB]);
  const a = await auth.listCredentials(tenantA, "fixture.example");
  const b = await auth.listCredentials(tenantB, "fixture.example");
  expect(a.map((x) => x.credentialId)).toEqual(["key-a"]);
  expect(b.map((x) => x.credentialId)).toEqual(["key-b"]);
  expect(await auth.hasCredentials(tenantB, "different.example")).toBe(false);
  expect(await auth.findLoginCredential(tenantB, "key-a", "fixture.example")).toBeNull();
  const login = (await auth.findLoginCredential(tenantA, "key-a", "fixture.example"))!;
  expect(await auth.advanceLoginCounter(tenantB, login, "fixture.example", 100)).toBe(false);
  expect(await auth.advanceLoginCounter(tenantA, login, "fixture.example", 7)).toBe(true);
  expect(await auth.advanceLoginCounter(tenantA, login, "fixture.example", 6)).toBe(false);
  expect((await auth.listCredentials(tenantA, "fixture.example"))[0].counter).toBe(7);
});

test("one PIN per account; writing or checking never selects another account's PIN", async () => {
  await Promise.all([auth.setPin(tenantA, "135789"), auth.setPin(tenantB, "248602")]);
  await auth.setPin(tenantA, "787891");
  expect(await auth.verifyPin(tenantA, "787891")).toBe(true);
  expect(await auth.verifyPin(tenantA, "248602")).toBe(false);
  expect(await auth.verifyPin(tenantB, "248602")).toBe(true);
  expect(await auth.verifyPin(tenantB, "135789")).toBe(false);
  await expect(auth.setPin(tenantA, "not-a-pin")).rejects.toThrow("PIN must be 6-10 digits");
});

test("sessions remain hashed, expire, and cannot be revoked across accounts", async () => {
  const a = await auth.createSession(tenantA, "fixture alpha");
  const b = await auth.createSession(tenantB, null);
  const aDigest = await hashToken(a);
  const bDigest = await hashToken(b);
  expect(a.length).toBe(43);
  expect((await auth.listSessions(tenantA)).map((r) => r.id)).toEqual([aDigest]);
  expect((await auth.listSessions(tenantB)).map((r) => r.id)).toEqual([bDigest]);
  expect(await auth.revokeSessionById(tenantB, aDigest)).toBe(false);
  expect(await auth.revokeSessionById(tenantA, a)).toBe(false);
  expect(await auth.revokeSessionById(tenantA, aDigest)).toBe(true);
  await database.sql.unsafe("UPDATE auth_sessions SET expires_at=now() - interval '1 minute' WHERE id=$1", [bDigest]);
  expect(await auth.listSessions(tenantB)).toEqual([]);
  await expect(auth.createSession(suspended, null)).rejects.toThrow("Session could not be created");
  await expect(auth.createSession(unverified, null)).rejects.toThrow("Session could not be created");
});

test("signing out the other sessions keeps the named one and never touches another account", async () => {
  const kept = await hashToken(await auth.createSession(tenantA, "here"));
  await auth.createSession(tenantA, "phone");
  await auth.createSession(tenantA, "laptop");
  const theirs = await hashToken(await auth.createSession(tenantB, null));
  expect(await auth.revokeOtherSessions(tenantA, kept)).toBe(2);
  expect((await auth.listSessions(tenantA)).map((r) => r.id)).toEqual([kept]);
  expect(await auth.revokeOtherSessions(tenantA, kept)).toBe(0);
  expect((await auth.listSessions(tenantB)).map((r) => r.id)).toEqual([theirs]);
});

test("HTTP snapshot rechecks the supplied account tag against trusted identity", async () => {
  await database.sql.unsafe("INSERT INTO daily_reports (user_id,report_date,full_report) "
    + "VALUES ($1,'2030-01-03','Alpha private report'), ($2,'2030-01-03','Beta private report')", [tenantA,tenantB]);
  await database.sql.unsafe("INSERT INTO notes (user_id,content,scope) VALUES ($1,'Alpha draft','personal'),($2,'Beta draft','personal')", [tenantA,tenantB]);
  const rawA = crypto.randomUUID();
  const rawB = crypto.randomUUID();
  const refA = crypto.randomUUID();
  const refB = crypto.randomUUID();
  await database.sql.unsafe("INSERT INTO raw_items (id,user_id,run_date,source_type,raw_content) "
    + "VALUES ($1,$2,'2030-01-03','personal_email',$3),($4,$5,'2030-01-03','personal_email',$6)",
    [rawA,tenantA,"From: alpha@example.test\nSubject: example\n\nDO_NOT_COPY_PRIVATE_BODY",
      rawB,tenantB,"From: beta@example.test\n\nFOREIGN_PRIVATE_BODY"]);
  await database.sql.unsafe("INSERT INTO extractions (id,user_id,raw_item_id,run_date) "
    + "VALUES ($1,$2,$3,'2030-01-03'), ($4,$5,$6,'2030-01-03')",[refA,tenantA,rawA,refB,tenantB,rawB]);
  await database.sql.unsafe("UPDATE daily_reports SET full_report=full_report || $2 WHERE user_id=$1",
    [tenantA, "\n<!--refs:" + refA + "," + refB + "-->"]);
  await database.sql.unsafe("UPDATE daily_reports SET full_report=full_report || $2 WHERE user_id=$1",
    [tenantB, "\n<!--refs:" + refB + "-->"]);
  await database.sql.unsafe("INSERT INTO active_topics (user_id,headline,domain,first_seen,last_updated) "
    + "VALUES ($1,'Alpha topic','AI','2030-01-01','2030-01-01'),($2,'Beta topic','AI','2030-01-01','2030-01-01')",[tenantA,tenantB]);
  await database.sql.unsafe("INSERT INTO contacts (user_id,identifier,name) "
    + "VALUES ($1,'same@example.test','Alpha contact'), ($2,'same@example.test','Beta contact')",[tenantA,tenantB]);
  await database.sql.unsafe("INSERT INTO context_builder_runs (user_id,mode,status,document) "
    + "VALUES ($1,'full','completed',$2::text::jsonb),($3,'full','completed',$4::text::jsonb)",
    [tenantA,JSON.stringify({fullContext:"# 1. Alpha context"}),tenantB,JSON.stringify({fullContext:"# 1. Beta context"})]);
  await database.sql.unsafe("INSERT INTO context_corrections (user_id,target_kind,target_key,operation,statement) "
    + "VALUES ($1,'document','same place','amend','Alpha correction'),($2,'document','same place','amend','Beta correction')", [tenantA,tenantB]);
  await database.sql.unsafe("INSERT INTO pipeline_runs (user_id,run_date,status,step_errors) VALUES "
    + "($1,'2030-01-03','completed',$2::text::jsonb)",
    [tenantA,JSON.stringify([{step:"phase1",attempt:1,error:"fixture: SECRET_CRASH_INTERNAL",ts:"2030-01-03T08:00:00Z"}])]);
  await database.sql.unsafe("INSERT INTO notification_reads (user_id,notification_key) VALUES($1,'report:2030-01-03')",[tenantA]);
  await database.sql.unsafe("INSERT INTO report_actions (user_id, run_date, kind, skill_name, parameters, preview, source_extraction_ids) "
    + "VALUES ($1,'2030-01-03','add_todo','todo','{}'::jsonb,$2::text::jsonb,ARRAY[$3::uuid,$4::uuid])",
    [tenantA, JSON.stringify({kind:"add_todo",title:"Alpha action"}),refA,refB]);
  const { tenantSnapshotResponse } = await import("../dashboard/src/lib/server/offline/tenantSnapshot");
  const request = (tag: string) => new Request("https://example.test/api/offline/snapshot", { headers: { "x-pidra-offline-profile": tag } });
  expect((await tenantSnapshotResponse(request(tenantA), null)).status).toBe(401);
  const old = await tenantSnapshotResponse(request(tenantA), tenantB);
  expect(old.status).toBe(409);
  expect(await old.json()).toEqual({error:"profile_changed"});
  const [yesA, yesB] = await Promise.all([
    tenantSnapshotResponse(request(tenantA),tenantA),tenantSnapshotResponse(request(tenantB),tenantB),
  ]);
  expect(yesA.headers.get("cache-control")).toBe("private, no-store");
  expect(yesA.headers.get("x-pidra-offline-profile")).toBe(tenantA);
  expect(yesB.headers.get("x-pidra-offline-profile")).toBe(tenantB);
  const [a, b] = await Promise.all([yesA.text(), yesB.text()]);
  expect(a).toContain("Alpha private report");
  expect(a).toContain("Alpha draft");
  expect(a).not.toContain("Beta private report");
  expect(a).not.toContain("Beta draft");
  expect(b).toContain("Beta private report");
  expect(b).not.toContain("Alpha private report");
  const content = JSON.parse(a);
  expect(Object.keys(content).sort()).toEqual(["contacts","contextDoc","corrections","extractions","notes","reports","topics"]);
  expect(content.notes).toHaveLength(1);
  expect(content.reports[0].pipelineRun.status).toBe("completed");
  expect(content.reports[0].readAt).not.toBeNull();
  expect(content.reports[0].actions[0].sourceIds).toEqual([refA]);
  expect(content.extractions).toHaveLength(1);
  expect(content.extractions[0]).toMatchObject({id:refA,sender:"alpha@example.test",rawContent:null});
  for (const phrase of ["Alpha topic","Alpha contact","Alpha context","Alpha correction"]) expect(a).toContain(phrase);
  for (const phrase of ["Beta topic","Beta contact","Beta context","Beta correction",refB,
    "DO_NOT_COPY_PRIVATE_BODY","FOREIGN_PRIVATE_BODY","SECRET_CRASH_INTERNAL"]) expect(a).not.toContain(phrase);
});
