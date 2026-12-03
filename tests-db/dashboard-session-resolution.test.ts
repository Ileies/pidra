// Use the real dashboard postgres.js pool via one execute-only session capability.
import { afterAll, expect, test } from "bun:test";
import { SQL } from "bun";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";
import { requireTenantId } from "../src/db/tenant-id";
import { setPrivateEnv } from "./fixtures/dashboard";
import { createTenantAppRole } from "./fixtures/tenant-app-role";
import { hashToken, randomToken } from "../dashboard/src/lib/server/session-token";

const adminUrl = process.env.PIDRA_TEST_DATABASE_URL;
if (!adminUrl) throw new Error("Run with bun run test:db");
const db = await createLegacyDatabase(adminUrl);
afterAll(db.close);
const users = Array.from({ length: 5 }, () => requireTenantId(crypto.randomUUID()));
const [a,b,suspended,unverified,deleted] = users;
const owner = {id:a,email:"alpha@example.test"};
const migrations = await readMigrations();
const sessionRoles = await makeFixtureSessionRoles(db.sql);
await runMigrations(db.sql,migrations,{through:1});
await db.sql.unsafe("INSERT INTO users (id,email,email_verified_at,role,status) VALUES ($1,$2,now(),'admin','active')",[a,owner.email]);
await runMigrations(db.sql,migrations,{through:5,owner,enforce:true,sessionRoles});
await db.sql.unsafe("INSERT INTO users (id,email,email_verified_at,status,deleted_at) VALUES "
  + "($1,'beta@example.test',now(),'active',NULL),($2,'suspended@example.test',now(),'suspended',NULL),"
  + "($3,'unverified@example.test',NULL,'active',NULL),($4,'deleted@example.test',now(),'active',now())",
  [b,suspended,unverified,deleted]);

async function fixtureCookie(user: string, lifetime = 60) {
  const raw = randomToken();
  const id = await hashToken(raw);
  await db.sql.unsafe("INSERT INTO auth_sessions (user_id,id,expires_at) "
    + "VALUES ($1,$2,now() + make_interval(secs => $3))", [user,id,lifetime]);
  return {raw,id};
}
const token = await Promise.all(users.map((u) => fixtureCookie(u)));
const expired = await fixtureCookie(a,-60);
const privileged = await createTenantAppRole(db, {
  daily_reports: ["SELECT"], notes: ["SELECT","INSERT","UPDATE"], note_revisions: ["SELECT"], note_loads: ["SELECT"],
  extractions: ["SELECT"], raw_items: ["SELECT"], feedback_events: ["SELECT"], contacts: ["SELECT"],
  context_builder_indexed_items: ["SELECT"], context_builder_runs: ["SELECT"], context_corrections: ["SELECT"],
  active_topics: ["SELECT"], pipeline_runs: ["SELECT"], report_actions: ["SELECT"], notification_reads: ["SELECT"],
});
const anonymous = await createTenantAppRole(db, {});
await db.sql.unsafe("GRANT " + sessionRoles.execute + " TO " + privileged.role + " WITH INHERIT TRUE, SET FALSE");
const rawApp = new SQL(privileged.url);
const rawAnonymous = new SQL(anonymous.url);
afterAll(async () => { await Promise.all([rawApp.close(),rawAnonymous.close()]); });
process.env.DATABASE_URL = privileged.url;
setPrivateEnv();

const { resolveTenantSession } = await import("../dashboard/src/lib/server/session-resolution");
const requests = await import("../dashboard/src/lib/server/offline/tenantRequest");

test("only one exact unexpired cookie for an active verified account resolves", async () => {
  const mine = await resolveTenantSession(token[0].raw);
  expect(mine).toMatchObject({user:a});
  expect(mine?.expiresAt).toBeGreaterThan(Date.now());
  expect(Object.keys(mine ?? {}).sort()).toEqual(["expiresAt","user"]);
  expect((await resolveTenantSession(token[1].raw))?.user).toBe(b);
  for (const raw of [undefined,"short",token[0].id,randomToken(),expired.raw,...token.slice(2).map((t) => t.raw)]) {
    expect(await resolveTenantSession(raw)).toBeNull();
  }
  expect(await rawApp.unsafe("SELECT * FROM pidra_auth.resolve_session($1::text)",[null])).toHaveLength(0);
  expect(await rawApp.unsafe("SELECT * FROM pidra_auth.resolve_session($1::text)",[token[0].id.toUpperCase()])).toHaveLength(0);
  expect(await rawApp.unsafe("SELECT * FROM pidra_auth.resolve_session($1::text)",[token[0].id+"\\n"])).toHaveLength(0);
});

test("app capability cannot read auth tables or substitute search_path/identity", async () => {
  await expect((async () => { await rawApp.unsafe("SELECT id FROM public.auth_sessions"); })()).rejects.toMatchObject({errno:"42501"});
  await expect((async () => { await rawApp.unsafe("SELECT id FROM public.users"); })()).rejects.toMatchObject({errno:"42501"});
  await expect((async () => { await rawAnonymous.unsafe("SELECT * FROM pidra_auth.resolve_session($1)",[token[0].id]); })())
    .rejects.toMatchObject({errno:"42501"});
  await rawApp.begin(async (tx) => {
    await tx.unsafe("CREATE TEMP TABLE auth_sessions (id text,user_id uuid,expires_at timestamptz)");
    await tx.unsafe("INSERT INTO pg_temp.auth_sessions VALUES ($1,$2,now()+interval '1 hour')",[token[0].id,b]);
    await tx.unsafe("SELECT set_config('app.user_id',$1,true),set_config('pidra.session_lookup_digest',$2,true)",[b,token[1].id]);
    await tx.unsafe("SET LOCAL search_path = pg_temp, public, pg_catalog");
    const rows = await tx.unsafe("SELECT * FROM pidra_auth.resolve_session($1::text)",[token[0].id]);
    expect(rows.map((r) => r.user_id)).toEqual([a]);
    const [scope] = await tx.unsafe("SELECT current_setting('app.user_id') AS owner, "
      + "current_setting('pidra.session_lookup_digest') AS lookup");
    expect(scope).toEqual({owner:b,lookup:token[1].id});
  });

  const [authority] = await db.sql.unsafe("SELECT p.prosecdef, p.proconfig, r.rolcanlogin,r.rolbypassrls,r.rolsuper,"
    + "has_function_privilege($1,'pidra_auth.resolve_session(text)','EXECUTE') AS anonymous_execute "
    + "FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_roles r ON r.oid=p.proowner "
    + "WHERE p.oid='pidra_auth.resolve_session(text)'::regprocedure",[anonymous.role]);
  expect(authority).toMatchObject({prosecdef:true,rolcanlogin:false,rolbypassrls:false,rolsuper:false,anonymous_execute:false});
  expect(authority.proconfig).toContain("search_path=pg_catalog, pg_temp");
});

test("concurrent evaluations through reused connections never exchange identities", async () => {
  const expected = Array.from({length:80}, (_,i) => i%2 ? b : a);
  const claims = await Promise.all(expected.map((_,i) => resolveTenantSession(token[i%2].raw)));
  expect(claims.map((claim) => claim?.user)).toEqual(expected);
});

test("revocation and suspension immediately stop new requests and reveal no credential", async () => {
  const revoked = await fixtureCookie(a);
  const disabled = await fixtureCookie(b);
  expect((await resolveTenantSession(revoked.raw))?.user).toBe(a);
  expect((await resolveTenantSession(disabled.raw))?.user).toBe(b);
  await db.sql.unsafe("DELETE FROM auth_sessions WHERE id=$1",[revoked.id]);
  expect(await resolveTenantSession(revoked.raw)).toBeNull();
  await db.sql.unsafe("UPDATE users SET status='suspended' WHERE id=$1",[b]);
  try { expect(await resolveTenantSession(disabled.raw)).toBeNull(); }
  finally { await db.sql.unsafe("UPDATE users SET status='active' WHERE id=$1",[b]); }
  const rejected = await requests.tenantOfflineProfile(revoked.raw);
  const payload = await rejected.text();
  expect(rejected.status).toBe(401);
  expect(payload).not.toContain(revoked.id);
  expect(payload).not.toContain(revoked.raw);
});

test("local offline request binds only the cookie's account, not a caller header", async () => {
  await db.sql.unsafe("INSERT INTO daily_reports (user_id,report_date,full_report) VALUES "
    + "($1,'2030-01-03','Alpha private report'),($2,'2030-01-03','Beta private report')",[a,b]);
  const request = (tag: string) => new Request("https://example.test/api/offline/snapshot", {headers:{"x-pidra-offline-profile":tag}});
  const profile = await requests.tenantOfflineProfile(token[0].raw);
  expect(profile.headers.get("cache-control")).toBe("private, no-store");
  expect(await profile.json()).toMatchObject({user:a});
  expect((await requests.tenantOfflineSnapshot(request(a),undefined)).status).toBe(401);
  expect((await requests.tenantOfflineSnapshot(request(b),token[0].raw)).status).toBe(409);
  const exact = await requests.tenantOfflineSnapshot(request(a),token[0].raw);
  expect(exact.status).toBe(200);
  expect(exact.headers.get("x-pidra-offline-profile")).toBe(a);
  const content = await exact.text();
  expect(content).toContain("Alpha private report");
  expect(content).not.toContain("Beta private report");
  for (const identity of [...token.map((t) => t.raw), ...token.map((t) => t.id)]) expect(content).not.toContain(identity);
});

test("local rehearsal refuses a second set of principals and execution outages do not look like expiry", async () => {
  const unrelated = await makeFixtureSessionRoles(db.sql);
  await expect(runMigrations(db.sql,migrations,{through:5,owner,enforce:true,sessionRoles:unrelated}))
    .rejects.toThrow("Session resolver role grants differ");
  expect(await runMigrations(db.sql,migrations,{through:5,owner,enforce:true,sessionRoles})).toEqual([]);

  await db.sql.unsafe("REVOKE EXECUTE ON FUNCTION pidra_auth.resolve_session(text) FROM " + sessionRoles.execute);
  try {
    const response = await requests.tenantOfflineProfile(token[0].raw);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({error:"session_unavailable"});
  } finally { await db.sql.unsafe("GRANT EXECUTE ON FUNCTION pidra_auth.resolve_session(text) TO " + sessionRoles.execute); }
  expect((await resolveTenantSession(token[0].raw))?.user).toBe(a);
});

const browserTest = process.env.PIDRA_SESSION_BROWSER === "1" ? test : test.skip;
browserTest("two Chromium tabs use an HttpOnly cookie; the old profile cannot read after switching or revoking", async () => {
  // The host and all data are synthetic. Only this fixture reaches the staged request handlers.
  const path = new URL("../dashboard", import.meta.url).pathname;
  const { chromium } = await import(Bun.resolveSync("playwright-core",path)) as typeof import("../dashboard/node_modules/playwright-core");
  const executablePath = process.env.PIDRA_CHROME ?? ["google-chrome","google-chrome-stable","chromium"].map((browser) => Bun.which(browser)).find(Boolean);
  if (!executablePath) throw new Error("No Chrome for the local session fixture");
  const first = await fixtureCookie(a);
  const second = await fixtureCookie(b);
  const local = Bun.serve({
    hostname:"127.0.0.1",
    port:0,
    fetch(req) {
      const httpOnlyToken = (req.headers.get("cookie") ?? "").match(/(?:^|; *)pidra_session=([A-Za-z0-9_-]+)(?:;|$)/)?.[1];
      const route = new URL(req.url).pathname;
      if (route === "/lease") return requests.tenantOfflineProfile(httpOnlyToken);
      if (route === "/mirror") return requests.tenantOfflineSnapshot(req,httpOnlyToken);
      return new Response("<!doctype html><title>Synthetic account boundary</title>",{headers:{"content-type":"text/html"}});
    },
  });
  const browser = await chromium.launch({executablePath,headless:true});
  try {
    const context = await browser.newContext();
    const tabs = await Promise.all([context.newPage(),context.newPage()]);
    await Promise.all(tabs.map((tab) => tab.goto(local.url.href)));
    const setCookie = (value:string) => context.addCookies([{ name:"pidra_session", value, url:local.url.href, httpOnly:true }]);
    const getLease = (tab: (typeof tabs)[number]) => tab.evaluate(async () => {
      const reply = await fetch("/lease");
      return { status:reply.status, body:await reply.json(), cookie:document.cookie };
    });
    const mirror = (tab: (typeof tabs)[number], user:string) => tab.evaluate(async (tag) => {
      const reply = await fetch("/mirror",{headers:{"x-pidra-offline-profile":tag}});
      return { status:reply.status, tag:reply.headers.get("x-pidra-offline-profile") };
    },user);
    await setCookie(first.raw);
    expect(await getLease(tabs[0])).toMatchObject({status:200,body:{user:a},cookie:""});
    expect(await mirror(tabs[0],a)).toEqual({status:200,tag:a});
    await setCookie(second.raw);
    expect(await mirror(tabs[0],a)).toEqual({status:409,tag:null});
    expect(await getLease(tabs[1])).toMatchObject({status:200,body:{user:b},cookie:""});
    expect(await mirror(tabs[1],b)).toEqual({status:200,tag:b});
    await db.sql.unsafe("DELETE FROM auth_sessions WHERE id=$1",[second.id]);
    expect(await mirror(tabs[1],b)).toEqual({status:401,tag:null});
  } finally { await browser.close(); local.stop(); }
},15_000);

test("owner-marked pending note can replay, while a changed cookie rejects the old tab before dispatch", async () => {
  await runMigrations(db.sql,migrations,{through:12,owner,enforce:true,sessionRoles});
  const { tenantNoteRequest } = await import("../dashboard/src/lib/server/offline/tenantNoteRequest");
  const { createTenantNote } = await import("../src/notes/tenant-mutations");
  const origin = "https://example.test";
  const id = crypto.randomUUID();
  let called = 0;
  const dispatch: import("../dashboard/src/lib/server/offline/tenantNoteRequest").TenantNoteDispatch = async (user, intent) => {
    called++;
    if (intent.kind !== "note.create") throw new Error("Fixture expects a create intent");
    await createTenantNote(user,intent.payload,{by:"user"});
    return {};
  };
  const request = (tag:string, requestOrigin = origin) => new Request(origin + "/offline-note-fixture", {
    method:"POST", headers:{origin:requestOrigin,"x-pidra-offline-profile":tag,"content-type":"application/json"},
    body:JSON.stringify({kind:"note.create",payload:{id,content:"same-owner waiting note",scope:"personal",expiresAt:null}}),
  });
  const denied = await tenantNoteRequest(request(a),token[1].raw,origin,dispatch);
  expect(denied.status).toBe(409);
  expect(denied.headers.get("x-pidra-offline-profile")).toBeNull();
  expect((await tenantNoteRequest(request(a,"https://other.example.test"),token[0].raw,origin,dispatch)).status).toBe(403);
  const huge = new Request(origin + "/offline-note-fixture", {
    method:"POST",headers:{origin,"x-pidra-offline-profile":a,"content-type":"application/json"},
    body:new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(128*1024+1)); controller.close(); } }),
  });
  expect((await tenantNoteRequest(huge,token[0].raw,origin,dispatch)).status).toBe(422);
  expect(called).toBe(0);
  for (let attempt=0;attempt<2;attempt++) {
    const reply = await tenantNoteRequest(request(a),token[0].raw,origin,dispatch);
    expect(reply.status).toBe(200);
    expect(reply.headers.get("x-pidra-offline-profile")).toBe(a);
  }
  const rows = await db.sql.unsafe("SELECT user_id,content FROM notes WHERE id=$1",[id]);
  expect(rows).toEqual([{user_id:a,content:"same-owner waiting note"}]);
});
