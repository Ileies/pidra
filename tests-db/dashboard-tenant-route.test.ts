// Real SvelteKit routes, a migrated local fixture and two cookies. No service DSN.
import { expect, test } from "bun:test";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";
import { createTenantAppRole } from "./fixtures/tenant-app-role";
import { randomToken, hashToken } from "../dashboard/src/lib/server/session-token";

const dashboard = new URL("../dashboard/", import.meta.url).pathname;
const staged = process.env.PIDRA_TENANT_ROUTE_BROWSER === "1" ? test : test.skip;
const route = "/api/offline/snapshot";
const pipelineStatus = (date = "2031-04-01") => "/api/pipeline/status?date=" + date;
async function startFixtureDashboard(database: string, enabled: boolean, owner?: string) {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  const origin = "http://127.0.0.1:" + port;
  const server = Bun.spawn([
    process.execPath, "--no-env-file", "--bun", "./node_modules/vite/bin/vite.js", "dev",
    "--host", "127.0.0.1", "--port", String(port), "--strictPort",
  ], {
    cwd: dashboard, stdout: "ignore", stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      DATABASE_URL: database,
      SKILLS_BRIDGE_URL: "http://127.0.0.1:1",
      PIDRA_TENANT_LOCAL_FIXTURE: enabled ? "1" : "0",
      // The single-owner seam the legacy login and session lookup read before any session exists.
      ...(owner ? { PIDRA_OWNER_USER_ID: owner } : {}),
    },
  });
  const stderr = new Response(server.stderr).text();
  const close = async () => {
    if (server.exitCode === null) server.kill();
    await server.exited;
    await stderr;
  };
  try {
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null) break;
      try {
        const response = await fetch(origin + "/api/health", { signal: AbortSignal.timeout(2500) });
        if (response.ok) return { origin, close };
      } catch { /* app compiles on its first request */ }
      await Bun.sleep(100);
    }
    throw new Error("Synthetic dashboard did not start");
  } catch {
    await close();
    throw new Error("Synthetic dashboard did not start (local Vite dev)");
  }
}

staged("real snapshot, language, navigation, read receipts, search, extraction and pipeline status use the narrow local boundary", async () => {
  const admin = process.env.PIDRA_TEST_DATABASE_URL;
  if (!admin) throw new Error("Run through bun run test:db");
  const database = await createLegacyDatabase(admin);
  const migrations = await readMigrations();
  const a = crypto.randomUUID();
  const b = crypto.randomUUID();
  const owner = { id:a, email:"legacy@example.test" };
  const reportDate = "2031-02-03";
  try {
    const roles = await makeFixtureSessionRoles(database.sql);
    await runMigrations(database.sql, migrations, { through:1 });
    await database.sql.unsafe("INSERT INTO users (id,email,email_verified_at,role) VALUES ($1,$2,now(),'admin')", [a,owner.email]);
    await runMigrations(database.sql, migrations, { through:6,owner,enforce:true,sessionRoles:roles });
    await database.sql.unsafe("INSERT INTO users (id,email,email_verified_at) VALUES ($1,'reader@example.test',now())", [b]);
    await database.sql.unsafe("INSERT INTO daily_reports (user_id,report_date,full_report) VALUES "
      + "($1,'2031-02-03','first reader fixture report'),($2,'2031-02-03','second reader fixture report')", [a,b]);
    await database.sql.unsafe("INSERT INTO daily_reports (user_id,report_date,full_report) VALUES "
      + "($1,'2031-04-01','first reader exclusive fixture report')", [a]);
    await database.sql.unsafe("INSERT INTO user_settings (user_id,content_language) VALUES ($1,'de')", [a]);
    await database.sql.unsafe("INSERT INTO questions (user_id,kind,question,first_asked,last_asked) VALUES "
      + "($1,'item','fixed synthetic question','2031-02-03','2031-02-03')",[a]);
    await database.sql.unsafe("INSERT INTO skill_executions (user_id,skill_name,status) VALUES ($1,'fixture','pending')",[b]);
    await database.sql.unsafe("INSERT INTO pipeline_runs (user_id,run_date,status) VALUES ($1,'2031-02-01','failed')",[a]);
    await database.sql.unsafe(`INSERT INTO pipeline_runs (user_id,run_date,status,started_at,failed_step,step_errors,duration_ms) VALUES
      ($1,'2031-04-01','running','2031-04-01T06:30:00Z',NULL,'[{"error":"Azure synthetic private stack"}]',NULL),
      ($2,'2031-04-01','failed','2031-04-01T07:30:00Z','Copper arbitrary failed step','[{"error":"Copper synthetic private stack"}]',973)`,[a,b]);
    const [exA, exB, exEmpty, rawA, rawB, rawEmpty, missing] = Array.from({length:7}, () => crypto.randomUUID());
    await database.sql.unsafe("INSERT INTO raw_items (id,user_id,run_date,source_type,source_name,raw_content) VALUES "
      + "($1,$2,'2031-02-03','personal_email','Azure archive A',$3),"
      + "($4,$5,'2031-02-03','personal_email','Copper archive B',$6),"
      + "($7,$2,'2031-02-03','personal_email',NULL,NULL)",
    [rawA,a,"Subject: Fixture A\r\nFrom: Reader A\r\n\r\nprivate body A\nFrom: Body-only A",
      rawB,b,"Subject: Fixture B\nFrom: Reader B\n\nprivate body B",rawEmpty]);
    await database.sql.unsafe("INSERT INTO extractions (id,user_id,raw_item_id,run_date,extracted_json) VALUES "
      + "($1,$2,$3,'2031-02-03',jsonb_build_object('headline','Indexed Azure report','key_claim','fixture archive <em>Azure</em>')),"
      + "($4,$5,$6,'2031-02-03',jsonb_build_object('headline','Indexed Copper report','key_claim','fixture archive Copper')),"
      + "($7,$2,$8,'2031-02-03','{}'::jsonb)",
    [exA,a,rawA,exB,b,rawB,exEmpty,rawEmpty]);
    await database.sql.unsafe("INSERT INTO notes (user_id,scope,content,deleted_at) VALUES "
      + "($1,'personal','fixture archive Azure note',NULL),($2,'personal','fixture archive Copper note',NULL),"
      + "($1,'personal','fixture archive discarded note',now())",[a,b]);
    await database.sql.unsafe("INSERT INTO feedback_events (user_id,extraction_id,event_type,signal_value) "
      + "VALUES ($1,$2,'weekly_review',1)",[a,exA]);
    const first = randomToken(), second = randomToken();
    const [firstDigest, secondDigest] = await Promise.all([hashToken(first),hashToken(second)]);
    await database.sql.unsafe("INSERT INTO auth_sessions (id,user_id,expires_at) VALUES "
      + "($1,$2,now()+interval '10 min'),($3,$4,now()+interval '10 min')", [firstDigest,a,secondDigest,b]);
    const app = await createTenantAppRole(database, {
      daily_reports:["SELECT"], notes:["SELECT"], note_revisions:["SELECT"], note_loads:["SELECT"],
      extractions:["SELECT"], raw_items:["SELECT"], feedback_events:["SELECT","INSERT","DELETE"], contacts:["SELECT"],
      context_builder_indexed_items:["SELECT"], context_builder_runs:["SELECT"], context_corrections:["SELECT"],
      active_topics:["SELECT"], pipeline_runs:["SELECT"], report_actions:["SELECT"], notification_reads:["SELECT","INSERT"],
      user_settings:["SELECT","INSERT","UPDATE"], questions:["SELECT"], skill_executions:["SELECT"],
    });
    await database.sql.unsafe("GRANT " + roles.execute + " TO " + app.role + " WITH INHERIT TRUE, SET FALSE");
    const { chromium } = await import(Bun.resolveSync("playwright-core",dashboard)) as typeof import("../dashboard/node_modules/playwright-core");
    const executablePath = process.env.PIDRA_CHROME ?? ["google-chrome","google-chrome-stable","chromium"].map((browser) => Bun.which(browser)).find(Boolean);
    if (!executablePath) throw new Error("No Chrome for the local route rehearsal");

    const active = await startFixtureDashboard(app.url,true);
    try {
      const browser = await chromium.launch({ executablePath,headless:true });
      try {
        const context = await browser.newContext();
        const tabs = await Promise.all([context.newPage(),context.newPage()]);
        await Promise.all(tabs.map((tab) => tab.goto(active.origin + "/api/health")));
        const setCookie = (value:string) => context.addCookies([{name:"pidra_session",value,url:active.origin,httpOnly:true,sameSite:"Strict"}]);
        const api = (
          tab: (typeof tabs)[number], user: string, endpoint = route, method = "GET", patch?: Record<string, unknown>,
        ) => tab.evaluate(async ({path, tag, verb, body}) => {
          const headers = {"x-pidra-offline-profile":tag,...(body ? {"content-type":"application/json"} : {})};
          const response = await fetch(path,{method:verb,headers,body:body ? JSON.stringify(body) : undefined});
          return {status:response.status,body:await response.text(), owner:response.headers.get("x-pidra-offline-profile"),
            cache:response.headers.get("cache-control"), readableCookies:document.cookie};
        }, {path:endpoint,tag:user,verb:method,body:patch});
        const searchRoute = "/api/search?q=fixt";
        const list = "/api/extractions?ids=" + [exA,exB].join(",");
        const raw = (id: string) => "/api/extractions/" + id + "/raw";
        const feedback = "/api/feedback";
        const rate = (tab: (typeof tabs)[number], user: string, id: string, signal: "1" | "-1") =>
          api(tab,user,feedback,"POST",{extraction_id:id,signal,userId:b});
        const ownSearch = async (tab: (typeof tabs)[number], user: string, own: string, foreign: string) => {
          const result = await api(tab,user,searchRoute + "&userId=" + (user === a ? b : a));
          expect(result).toMatchObject({status:200,owner:user,cache:"private, no-store"});
          expect(result.body).not.toContain(foreign);
          expect(result.body).not.toContain("discarded");
          expect(result.body).not.toContain("private body");
          expect(result.body).not.toContain("<em>");
          const hits = JSON.parse(result.body).hits;
          expect(hits, JSON.stringify(hits)).toHaveLength(user === a ? 4 : 3);
          expect(new Set(hits.map((hit: {kind:string}) => hit.kind))).toEqual(new Set(["report","extraction","note"]));
          expect(hits).toContainEqual(expect.objectContaining({kind:"extraction",id:own,
            snippet:expect.stringContaining("<mark>fixture</mark>")}));
        };
        const settings = "/api/settings";
        const nav = "/api/nav-badges";
        const receipt = "/api/notifications/report-read/" + reportDate;
        const read = (tab: (typeof tabs)[number], user: string) => api(tab,user);
        expect((await read(tabs[0],a)).status).toBe(401);
        await setCookie(first);
        const prior = await read(tabs[0],a);
        expect(prior).toMatchObject({status:200,owner:a,cache:"private, no-store",readableCookies:""});
        expect(prior.body).toContain("first reader fixture report");
        expect(prior.body).not.toContain("second reader fixture report");
        expect(prior.body).not.toContain(first);
        expect(prior.body).not.toContain(firstDigest);
        const statusA = await api(tabs[0],a,pipelineStatus() + "&userId=" + b);
        expect(statusA).toMatchObject({status:200,owner:a,cache:"private, no-store"});
        expect(JSON.parse(statusA.body)).toEqual({hasReport:true,run:{
          status:"running",failedStep:null,stepErrors:[],startedAt:"2031-04-01T06:30:00.000Z",durationMs:null,
        }});
        expect(await api(tabs[0],a,pipelineStatus("2031-02-29"))).toMatchObject({
          status:400,owner:a,cache:"private, no-store",body:'{"error":"Invalid date"}',
        });
        await ownSearch(tabs[0],a,exA,"Copper");
        expect(await api(tabs[0],a,"/api/search?q=Copper")).toMatchObject({status:200,body:'{"hits":[]}'});
        expect(await api(tabs[0],a,"/api/search?q=a")).toMatchObject({status:200,body:'{"hits":[]}'});
        const aItems = await api(tabs[0],a,list);
        expect(aItems).toMatchObject({status:200,owner:a,cache:"private, no-store"});
        expect(JSON.parse(aItems.body).items).toEqual([expect.objectContaining({
          id:exA, rawContent:null, sender:"Reader A", rating:null,
        })]);
        expect(aItems.body).not.toContain("private body");
        expect(aItems.body).not.toContain("Body-only");
        expect(await api(tabs[0],a,raw(exA))).toMatchObject({
          status:200,owner:a,cache:"private, no-store",
          body:JSON.stringify({rawContent:"Subject: Fixture A\nFrom: Reader A\n\nprivate body A\nFrom: Body-only A"}),
        });
        expect(await api(tabs[0],a,raw(exB))).toMatchObject({status:404,owner:a,body:'{"error":"Not found"}'});
        expect(await api(tabs[0],a,raw(missing))).toMatchObject({status:404,owner:a,body:'{"error":"Not found"}'});
        expect(await api(tabs[0],a,raw(exEmpty))).toMatchObject({status:200,owner:a,body:'{"rawContent":null}'});
        expect(await api(tabs[0],a,raw("not-a-uuid"))).toMatchObject({status:400,owner:a});
        expect(await rate(tabs[0],a,exB,"1")).toMatchObject({status:404,owner:a});
        expect(await rate(tabs[0],a,missing,"1")).toMatchObject({status:404,owner:a});
        expect(await api(tabs[0],a,feedback,"POST",{extraction_id:{id:exA},signal:"1"})).toMatchObject({status:400});
        const concurrent = await Promise.all(Array.from({length:12}, () => rate(tabs[0],a,exA,"1")));
        expect(concurrent.every((reply) => reply.status === 200 && reply.owner === a)).toBe(true);
        expect(await database.sql.unsafe(
          "SELECT count(*)::int AS total FROM feedback_events WHERE extraction_id=$1 AND event_type='explicit_plus'",[exA],
        )).toEqual([{total:1}]);
        expect(await rate(tabs[0],a,exA,"-1")).toMatchObject({status:200,owner:a});
        expect(JSON.parse((await api(tabs[0],a,list)).body).items).toEqual([
          expect.objectContaining({id:exA, rating:"explicit_minus"}),
        ]);
        expect(JSON.parse((await api(tabs[0],a,nav)).body)).toEqual({
          hasPendingQuestions:true, navBadges:{"/":2,"/questions":1,"/runs":2,"/skills":0},
        });
        expect(JSON.parse((await api(tabs[0],a,settings)).body)).toEqual({uiLanguage:"en",contentLanguage:"de"});
        const changed = await api(tabs[0],a,settings,"PATCH",{contentLanguage:"fr",userId:b});
        expect(changed).toMatchObject({status:200,owner:a,cache:"private, no-store"});
        expect(JSON.parse(changed.body)).toEqual({uiLanguage:"en",contentLanguage:"fr"});
        expect((await api(tabs[0],a,settings,"PATCH",{contentLanguage:"invalid"})).status).toBe(400);
        const foreignOrigin = await fetch(active.origin+settings,{
          method:"PATCH",
          headers:{origin:"https://other.example.test",cookie:"pidra_session="+first,
            "x-pidra-offline-profile":a,"content-type":"application/json"},
          body:JSON.stringify({contentLanguage:"zh"}),
        });
        expect(foreignOrigin.status).toBe(403);
        expect(await api(tabs[0],a,receipt,"POST")).toMatchObject({status:204,owner:a,body:""});
        const [timestamp] = await database.sql.unsafe(
          "SELECT read_at::text AS read_at FROM notification_reads WHERE user_id=$1",[a],
        );
        expect(timestamp?.read_at).toBeString();
        expect(JSON.parse((await api(tabs[0],a,nav)).body).navBadges["/"]).toBe(1);
        await setCookie(second);
        const stale = await read(tabs[0],a);
        expect(stale).toMatchObject({status:409,owner:null});
        expect(stale.body).not.toContain("fixture report");
        const after = await read(tabs[1],b);
        expect(after).toMatchObject({status:200,owner:b,cache:"private, no-store",readableCookies:""});
        expect(after.body).toContain("second reader fixture report");
        expect(after.body).not.toContain("first reader fixture report");
        const statusB = await api(tabs[1],b,pipelineStatus());
        expect(statusB).toMatchObject({status:200,owner:b,cache:"private, no-store"});
        expect(JSON.parse(statusB.body)).toEqual({hasReport:false,run:{
          status:"failed",failedStep:null,stepErrors:[],startedAt:"2031-04-01T07:30:00.000Z",durationMs:973,
        }});
        expect(await api(tabs[1],b,pipelineStatus("2031-02-01"))).toMatchObject({
          status:200,owner:b,cache:"private, no-store",body:'{"hasReport":false,"run":null}',
        });
        expect(await api(tabs[0],a,pipelineStatus())).toMatchObject({
          status:409,owner:null,cache:"private, no-store",body:'{"error":"profile_changed"}',
        });
        await ownSearch(tabs[1],b,exB,"Azure");
        expect(await api(tabs[0],a,searchRoute)).toMatchObject({status:409,owner:null});
        expect(await api(tabs[0],a,list)).toMatchObject({status:409,owner:null});
        expect(await api(tabs[0],a,raw(exB))).toMatchObject({status:409,owner:null});
        expect(await rate(tabs[0],a,exB,"-1")).toMatchObject({status:409,owner:null});
        expect(JSON.parse((await api(tabs[1],b,list)).body).items).toEqual([
          expect.objectContaining({id:exB, rawContent:null, sender:"Reader B", rating:null}),
        ]);
        expect(await api(tabs[1],b,raw(exA))).toMatchObject({status:404,owner:b});
        expect(await api(tabs[1],b,raw(exB))).toMatchObject({status:200,owner:b,cache:"private, no-store"});
        expect(await rate(tabs[1],b,exA,"1")).toMatchObject({status:404,owner:b});
        expect(await rate(tabs[1],b,exB,"1")).toMatchObject({status:200,owner:b});
        expect(await database.sql.unsafe("SELECT user_id,event_type,signal_value FROM feedback_events ORDER BY event_type"))
          .toEqual([
            {user_id:a,event_type:"explicit_minus",signal_value:-1},
            {user_id:b,event_type:"explicit_plus",signal_value:1},
            {user_id:a,event_type:"weekly_review",signal_value:1},
          ]);
        expect(JSON.parse((await api(tabs[1],b,nav)).body)).toEqual({
          hasPendingQuestions:false, navBadges:{"/":1,"/questions":0,"/runs":1,"/skills":1},
        });
        expect(await api(tabs[0],a,nav)).toMatchObject({status:409,owner:null});
        const other = JSON.parse(after.body);
        expect(other.reports.find((r: {id:string}) => r.id===reportDate).readAt).toBeNull();
        expect(await api(tabs[0],a,settings,"PATCH",{contentLanguage:"zh"})).toMatchObject({status:409,owner:null});
        expect(await api(tabs[0],a,receipt,"POST")).toMatchObject({status:409,owner:null});
        expect(JSON.parse((await api(tabs[1],b,settings)).body)).toEqual({uiLanguage:"en",contentLanguage:"en"});
        expect(await api(tabs[1],b,settings,"PATCH",{uiLanguage:"de"})).toMatchObject({status:200,owner:b});
        expect(JSON.parse((await api(tabs[1],b,settings)).body)).toEqual({uiLanguage:"de",contentLanguage:"en"});
        expect(await api(tabs[1],b,receipt,"POST")).toMatchObject({status:204,owner:b});
        expect(JSON.parse((await api(tabs[1],b,nav)).body).navBadges["/"]).toBe(0);
        // Do not reveal if a date only exists in the other account. This does not insert a row.
        expect(await api(tabs[1],b,"/api/notifications/report-read/2031-04-01","POST")).toMatchObject({status:204,owner:b});
        expect(await api(tabs[1],b,"/api/notifications/report-read/bad-date","POST")).toMatchObject({status:400,owner:b});
        const readRows = await database.sql.unsafe("SELECT user_id,notification_key FROM notification_reads");
        expect(readRows).toHaveLength(2);
        expect(new Set(readRows.map((row) => row.user_id))).toEqual(new Set([a,b]));
        expect(readRows.every((row) => row.notification_key==="report:"+reportDate)).toBe(true);
        await setCookie(first);
        expect(JSON.parse((await api(tabs[0],a,settings)).body)).toEqual({uiLanguage:"en",contentLanguage:"fr"});
        expect(await api(tabs[0],a,receipt,"POST")).toMatchObject({status:204,owner:a});
        const [same] = await database.sql.unsafe("SELECT read_at::text AS read_at FROM notification_reads WHERE user_id=$1",[a]);
        expect(same.read_at).toBe(timestamp.read_at);
        await setCookie(second);
        await database.sql.unsafe("DELETE FROM auth_sessions WHERE id=$1",[secondDigest]);
        expect(await read(tabs[1],b)).toMatchObject({status:401,owner:null});
        expect(await api(tabs[1],b,settings,"PATCH",{contentLanguage:"es"})).toMatchObject({status:401,owner:null});
        expect(await api(tabs[1],b,receipt,"POST")).toMatchObject({status:401,owner:null});
        for (const endpoint of [searchRoute,list,raw(exB)]) {
          expect(await api(tabs[1],b,endpoint)).toMatchObject({status:401,owner:null});
        }
        expect(await rate(tabs[1],b,exB,"-1")).toMatchObject({status:401,owner:null});
        expect(await api(tabs[1],b,pipelineStatus())).toMatchObject({
          status:401,owner:null,cache:"private, no-store",body:'{"error":"unauthorized"}',
        });
        await context.clearCookies();
        expect(await tabs[1].evaluate(async () => (await fetch("/api/settings")).status)).toBe(401);
      } finally { await browser.close(); }
    } finally { await active.close(); }

    // Keep the same real Svelte route, but provide a deliberately invalid local test DSN.
    // The guarded path must return before either SQL pool can connect, rather than falling back.
    const rejected = await startFixtureDashboard("postgres://unused@127.0.0.1:1/non_fixture",true);
    try {
      const response = await fetch(rejected.origin + route,{
        headers:{"x-pidra-offline-profile":a,cookie:"pidra_session="+randomToken()},
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({error:"local_fixture_unavailable"});
    } finally { await rejected.close(); }
    // Guard against an accidental change to the default wire format and authentication.
    const legacyDb = await createLegacyDatabase(admin);
    try {
      const cookie = randomToken();
      // The default (non-fixture) wire format on the migrated layout, as the single owner.
      const legacyOwner = crypto.randomUUID();
      await runMigrations(legacyDb.sql, migrations, { through:1 });
      await legacyDb.sql.unsafe("INSERT INTO users (id,email,email_verified_at,role) VALUES ($1,'legacy-owner@example.test',now(),'admin')",[legacyOwner]);
      await runMigrations(legacyDb.sql, migrations, { through:4, owner:{ id:legacyOwner,email:"legacy-owner@example.test" }, enforce:true });
      await legacyDb.sql.unsafe("INSERT INTO auth_sessions (user_id,id,expires_at) VALUES ($1,$2,now()+interval '10 min')",[legacyOwner,await hashToken(cookie)]);
      await legacyDb.sql.unsafe("INSERT INTO daily_reports (user_id,report_date,full_report) VALUES ($1,'2031-02-03','legacy fixture report')",[legacyOwner]);
      await legacyDb.sql.unsafe(`INSERT INTO pipeline_runs (user_id,run_date,status,started_at,failed_step,step_errors,duration_ms)
        VALUES ($1,'2031-02-03','failed','2031-02-03T06:30:00Z','legacy-only step','[{"error":"legacy synthetic diagnostic"}]',316)`,[legacyOwner]);
      const legacyApp = await createTenantAppRole(legacyDb, {
        auth_sessions:["SELECT","UPDATE"], daily_reports:["SELECT"], notes:["SELECT"], note_revisions:["SELECT"], note_loads:["SELECT"],
        extractions:["SELECT"], raw_items:["SELECT"], feedback_events:["SELECT","INSERT","DELETE"], contacts:["SELECT"],
        context_builder_indexed_items:["SELECT"], context_builder_runs:["SELECT"], context_corrections:["SELECT"],
        active_topics:["SELECT"], pipeline_runs:["SELECT"], report_actions:["SELECT"], notification_reads:["SELECT","INSERT","UPDATE"],
        user_settings:["SELECT","INSERT","UPDATE"], questions:["SELECT"], skill_executions:["SELECT"],
      });
      const legacy = await startFixtureDashboard(legacyApp.url,false,legacyOwner);
      try {
        const prior = await fetch(legacy.origin+route,{headers:{cookie:"pidra_session="+cookie,"x-pidra-offline-profile":a}});
        expect(prior.status).toBe(200);
        expect(prior.headers.get("etag")).not.toBeNull();
        expect(prior.headers.get("x-pidra-offline-profile")).toBeNull();
        const body = await prior.json();
        expect(body).toMatchObject({mode:"full",stores:{reports:[{id:"2031-02-03"}]}});
        const settings = await fetch(legacy.origin+"/api/settings",{headers:{cookie:"pidra_session="+cookie}});
        expect(settings.status).toBe(200);
        expect(settings.headers.get("x-pidra-offline-profile")).toBeNull();
        expect(await settings.json()).toEqual({uiLanguage:"en",contentLanguage:"en"});
        const nav = await fetch(legacy.origin+"/api/nav-badges",{headers:{cookie:"pidra_session="+cookie}});
        expect(nav.status).toBe(200);
        expect(nav.headers.get("x-pidra-offline-profile")).toBeNull();
        expect((await nav.json()).navBadges["/"]).toBe(1);
        const receipt = await fetch(legacy.origin+"/api/notifications/report-read/2031-02-03",{
          method:"POST",headers:{cookie:"pidra_session="+cookie,origin:legacy.origin},
        });
        expect(receipt.status).toBe(204);
        expect(receipt.headers.get("x-pidra-offline-profile")).toBeNull();
        const oldStatus = await fetch(legacy.origin+pipelineStatus(reportDate),{headers:{cookie:"pidra_session="+cookie}});
        expect(oldStatus.status).toBe(200);
        expect(oldStatus.headers.get("x-pidra-offline-profile")).toBeNull();
        expect(await oldStatus.json()).toEqual({hasReport:true,run:{status:"failed",failedStep:"legacy-only step",
          stepErrors:[{error:"legacy synthetic diagnostic"}],startedAt:"2031-02-03T06:30:00.000Z",durationMs:316}});
        const legacySearch = await fetch(legacy.origin+"/api/search?q=fixture",{headers:{cookie:"pidra_session="+cookie}});
        expect(legacySearch.status).toBe(200);
        expect(legacySearch.headers.get("x-pidra-offline-profile")).toBeNull();
        expect(await legacySearch.json()).toMatchObject({hits:[{kind:"report",id:reportDate}]});
        expect(JSON.stringify(body)).toContain("legacy fixture report");
      } finally { await legacy.close(); }
    } finally { await legacyDb.close(); }
  } finally { await database.close(); }
},60_000);
