// Local, real Chromium WebAuthn and dashboard login. No mailbox, verification sender or provider.
import { expect,test } from "bun:test";
import type { Browser,Page } from "../dashboard/node_modules/playwright-core";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations,runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";
import { createTenantAppRole } from "./fixtures/tenant-app-role";
import { enableAuthenticator } from "./fixtures/virtual-passkeys";
import { requireTenantId } from "../src/db/tenant-id";
import { zonedToIso } from "../src/util/time";
import { hashToken } from "../dashboard/src/lib/server/session-token";

const dashboard = new URL("../dashboard/",import.meta.url).pathname;
const scheduleWorker = new URL("./fixtures/scheduler-process.ts",import.meta.url).pathname;
const browserTest = process.env.PIDRA_TENANT_ACCESS_BROWSER === "1" ? test : test.skip;
const paths = {open:"/api/auth/beta/challenge",finish:"/api/auth/beta/verify",profile:"/api/offline/profile",
  verify:"/api/auth/webauthn/verify",pin:"/api/auth/pin/verify"};

async function serve(database:string, accounts:readonly string[]) {
  const probe = Bun.listen({hostname:"127.0.0.1",port:0,socket:{data(){}}});
  const {port} = probe;
  probe.stop(true);
  const origin = "http://localhost:"+port;
  const child = Bun.spawn([process.execPath,"--no-env-file","--bun","./node_modules/vite/bin/vite.js","dev",
    "--host","127.0.0.1","--port",String(port),"--strictPort"],{
    cwd:dashboard,stdout:"ignore",stderr:"pipe",env:{
      PATH:process.env.PATH ?? "",HOME:process.env.HOME ?? "",DATABASE_URL:database,
      AUTH_RP_ID:"localhost",AUTH_ORIGIN:origin,PIDRA_TENANT_LOCAL_FIXTURE:"1",VITE_PIDRA_LOCAL_PROFILE:"1",
      PIDRA_TENANT_LOGIN_FIXTURE:"1",PIDRA_TENANT_ACCESS_FIXTURE:"1",PIDRA_TENANT_ACCESS_ACCOUNTS:JSON.stringify(accounts),
      SKILLS_BRIDGE_URL:"http://127.0.0.1:1",
    },
  });
  const errors = new Response(child.stderr).text();
  const close = async () => { if (child.exitCode === null) child.kill(); await child.exited; await errors; };
  for (let i=0;i<120 && child.exitCode===null;i++) {
    try {
      if ((await fetch("http://127.0.0.1:"+port+"/api/health",{signal:AbortSignal.timeout(800)})).ok) return {origin,close};
    } catch { /* Wait for the throwaway dev server. */ }
    await Bun.sleep(100);
  }
  await close();
  throw new Error("Local beta dashboard could not start");
}

async function newBrowser(browser:Browser) {
  const context = await browser.newContext();
  context.setDefaultTimeout(13_000);
  const page = await context.newPage();
  await enableAuthenticator(page);
  return {context,page};
}

async function register(page:Page, origin:string, kind:"invite"|"recovery", code:string) {
  const doc = await page.goto(origin+"/login?access=1");
  expect(doc?.status()).toBe(200);
  expect(doc?.headers()["cache-control"]).toBe("private, no-store");
  await page.waitForLoadState("networkidle");
  await page.getByRole("heading",{name:"Local Beta access",exact:true}).waitFor();
  await page.getByRole("combobox",{name:"Access method",exact:true}).selectOption(kind);
  await page.getByLabel("Code",{exact:true}).fill(code);
  const result = page.waitForResponse((response)=>new URL(response.url()).pathname===paths.finish);
  await page.getByRole("button",{name:"Register a passkey",exact:true}).click();
  expect((await result).status()).toBe(200);
  await page.getByText("Passkey saved. Sign in with your new key.",{exact:true}).waitFor();
}

async function beginPin(page:Page, origin:string, defaultLanding=false) {
  await page.goto(origin+(defaultLanding ? "/login" : "/login?redirect=%2Flogin"));
  await page.waitForLoadState("networkidle");
  const checked = page.waitForResponse((response)=>new URL(response.url()).pathname===paths.verify);
  await page.getByRole("button",{name:"Sign in with passkey",exact:true}).click();
  expect((await checked).status()).toBe(200);
  await page.getByPlaceholder("PIN").waitFor();
}

async function checkPin(page:Page, pin:string) {
  const result = page.waitForResponse((response)=>new URL(response.url()).pathname===paths.pin);
  await page.getByPlaceholder("PIN").fill(pin);
  await page.getByRole("button",{name:"Continue",exact:true}).click();
  return (await result).status();
}

async function profile(page:Page) {
  return page.evaluate(async (path)=>{
    const response=await fetch(path,{cache:"no-store"});
    const body=await response.json();
    return {status:response.status,user:body.user ?? null};
  },paths.profile);
}

async function scheduleWithoutSources(action:"tick"|"dispatch", user:string, when:string, database:string) {
  const child = Bun.spawn([process.execPath,"--no-env-file",scheduleWorker,action,user,when,"Europe/Berlin","empty_sources"],{
    env:{PATH:process.env.PATH ?? "",DATABASE_URL:database,
      PIDRA_TENANT_SCHEDULER_FIXTURE:"1",PIDRA_TENANT_EXTRACTION_FIXTURE:"1"},
    stdout:"pipe",stderr:"pipe",
  });
  const [out,err,exit]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
  expect({exit,err:err.trim()}).toEqual({exit:0,err:""});
  return out.trim().split("\n");
}

browserTest("real beta invitation, source-free first briefing, and passkey recovery in Chromium",async () => {
  const db = await createLegacyDatabase(process.env.PIDRA_TEST_DATABASE_URL ?? "");
  const a = requireTenantId(crypto.randomUUID()), b = requireTenantId(crypto.randomUUID());
  try {
    const owner = {id:a,email:"invited-a@example.test"};
    const migrations=await readMigrations(), sessionRoles=await makeFixtureSessionRoles(db.sql);
    await runMigrations(db.sql,migrations,{through:1});
    await db.sql`INSERT INTO public.users (id,email,email_verified_at,role) VALUES (${a},${owner.email},now(),'admin')`;
    await runMigrations(db.sql,migrations,{through: 22,owner,enforce:true,sessionRoles});
    await db.sql`INSERT INTO public.users (id,email,email_verified_at) VALUES (${b},'invited-b@example.test',now())`;
    const pinA="263740", pinB="537219";
    await db.sql`INSERT INTO public.auth_pin (user_id,pin_hash) VALUES
      (${a},${await Bun.password.hash(pinA,{algorithm:"argon2id"})}),(${b},${await Bun.password.hash(pinB,{algorithm:"argon2id"})})`;
    const role=await createTenantAppRole(db,{
      auth_credentials:["SELECT","INSERT","UPDATE","DELETE"],auth_sessions:["INSERT","DELETE"],
      beta_access_grants:["SELECT","INSERT","UPDATE"],
      daily_reports:["SELECT"],notes:["SELECT"],note_revisions:["SELECT"],note_loads:["SELECT"],extractions:["SELECT"],raw_items:["SELECT"],feedback_events:["SELECT"],
      contacts:["SELECT"],context_builder_indexed_items:["SELECT"],context_builder_runs:["SELECT"],
      context_corrections:["SELECT"],active_topics:["SELECT"],pipeline_runs:["SELECT"],report_actions:["SELECT"],
      notification_reads:["SELECT","INSERT"],
    });
    await db.sql.unsafe(`GRANT SELECT (id,status,email_verified_at,deleted_at) ON public.users TO ${role.role}`);
    await db.sql.unsafe(`GRANT SELECT (user_id,pin_hash) ON public.auth_pin TO ${role.role}`);
    await db.sql.unsafe(`GRANT ${sessionRoles.execute} TO ${role.role} WITH INHERIT TRUE, SET FALSE`);
    process.env.DATABASE_URL=role.url;
    process.env.PIDRA_TENANT_ACCESS_FIXTURE="1";
    const {issueLocalBetaAccess}=await import("../src/auth/tenant-beta-access");
    const scheduler=await createTenantAppRole(db,{
      jobs:["SELECT","INSERT","UPDATE"],pipeline_runs:["SELECT","INSERT","UPDATE"],pipeline_run_steps:["SELECT","INSERT","UPDATE"],
      daily_reports:["SELECT","INSERT","UPDATE"],raw_items:["SELECT"],extractions:["SELECT","INSERT","UPDATE","DELETE"],
      notes:["SELECT"],note_loads:["INSERT"],contacts:["SELECT"],source_quality:["SELECT"],prompt_versions:["SELECT"],
      newsletter_sender_rules:["SELECT"],rss_feeds:["SELECT"],
    });
    await db.sql.unsafe(`GRANT SELECT (id,status,email_verified_at,deleted_at) ON public.users TO ${scheduler.role}`);
    await db.sql.unsafe(`GRANT SELECT (user_id,account_user,kind,custom_instructions,created_at) ON public.email_accounts TO ${scheduler.role}`);
    const expires = () => new Date(Date.now()+180_000);
    const inviteA = await issueLocalBetaAccess(a,"invite",expires());
    const inviteB = await issueLocalBetaAccess(b,"invite",expires());
    const recoveryA = await issueLocalBetaAccess(a,"recovery",expires());
    const server=await serve(role.url,[a,b]);
    try {
      const {chromium}=await import(Bun.resolveSync("playwright-core",dashboard)) as typeof import("../dashboard/node_modules/playwright-core");
      const executablePath=process.env.PIDRA_CHROME ?? ["google-chrome","google-chrome-stable","chromium"].map(x=>Bun.which(x)).find(Boolean);
      if (!executablePath) throw new Error("No local Chromium");
      const browser=await chromium.launch({executablePath,headless:true});
      try {
        const first=await newBrowser(browser), second=await newBrowser(browser), replacement=await newBrowser(browser);
        const post=(path:string,body:object,origin=server.origin)=>fetch(server.origin+path,{method:"POST",
          headers:{"content-type":"application/json",origin},body:JSON.stringify(body)});
        // The dashboard's cross-site guard answers before the fixture mode is even looked at.
        expect((await post(paths.open,{kind:"invite",code:inviteA},"http://outside.test")).status).toBe(403);
        expect((await post("/api/auth/register/challenge",{})).status).toBe(404);

        await register(first.page,server.origin,"invite",inviteA);
        expect(await profile(first.page)).toEqual({status:401,user:null});
        expect((await post(paths.open,{kind:"invite",code:inviteA})).status).toBe(400);
        await register(second.page,server.origin,"invite",inviteB);
        await beginPin(first.page,server.origin);
        expect(await checkPin(first.page,pinA)).toBe(200);
        await first.page.waitForURL(/\/login$/);
        expect(await profile(first.page)).toEqual({status:200,user:a});

        // B has never connected a source. Sign in to the actual default landing UI.
        // Keep the simulated browser day inside the server-issued session lease.
        const day=new Date(Date.now()+2*86_400_000).toISOString().slice(0,10);
        const due=zonedToIso(day+"T06:30","Europe/Berlin")!;
        const beforeDue=new Date(Date.parse(due)-60_000).toISOString();
        await second.page.clock.setFixedTime(new Date(beforeDue));
        await beginPin(second.page,server.origin,true);
        expect(await checkPin(second.page,pinB)).toBe(200);
        await second.page.waitForURL(server.origin+"/"+day);
        expect(await profile(second.page)).toEqual({status:200,user:b});
        await second.page.getByRole("heading",{name:/^Your first briefing arrives .+ shortly after \d\d:\d\d$/}).waitFor();
        expect(await db.sql`SELECT id FROM daily_reports WHERE user_id=${b}`).toHaveLength(0);
        expect(await db.sql`SELECT id FROM email_accounts WHERE user_id=${b}`).toHaveLength(0);
        expect(await scheduleWithoutSources("tick",b,beforeDue,scheduler.url)).toEqual(["not_due"]);
        expect(await scheduleWithoutSources("tick",b,due,scheduler.url)).toEqual(["queued"]);
        expect(await scheduleWithoutSources("dispatch",b,due,scheduler.url))
          .toEqual(["empty synthesis entered","empty synthesis entered","completed"]);
        expect(await db.sql`SELECT id FROM raw_items WHERE user_id=${b}`).toHaveLength(0);
        const [emptyReport]=await db.sql`SELECT full_report,item_count,items_included,ai_calls,web_searches_run
          FROM daily_reports WHERE user_id=${b} AND report_date=${day}`;
        expect({...emptyReport}).toEqual({full_report:`# Morning Briefing - ${day}\n\n---\n\n`,
          item_count:0,items_included:0,ai_calls:2,web_searches_run:0});
        await second.page.clock.setFixedTime(new Date(due));
        await second.page.reload();
        await second.page.getByRole("heading",{name:`Morning Briefing - ${day}`,exact:true}).waitFor();
        expect(await second.page.locator(".report-body").innerText()).toBe(`Morning Briefing - ${day}`);
        expect(await db.sql`SELECT id FROM daily_reports WHERE user_id=${a}`).toHaveLength(0);

        // A's old passkey finishes its first step but waits at the PIN while recovery occurs.
        await beginPin(first.page,server.origin);
        const attempt = await post(paths.open,{kind:"recovery",code:recoveryA});
        expect(attempt.status).toBe(200);
        const {nonce}=await attempt.json();
        expect((await post(paths.finish,{code:recoveryA,nonce,response:{id:"invalid"}})).status).toBe(400);
        expect(await profile(first.page)).toEqual({status:200,user:a});
        expect(await profile(second.page)).toEqual({status:200,user:b});
        const [old]=await db.sql`SELECT credential_id FROM auth_credentials WHERE user_id=${a}`;
        await register(replacement.page,server.origin,"recovery",recoveryA);
        expect(await profile(first.page)).toEqual({status:401,user:null});
        expect(await profile(second.page)).toEqual({status:200,user:b});
        expect(await checkPin(first.page,pinA)).toBe(401);
        expect((await post(paths.open,{kind:"recovery",code:recoveryA})).status).toBe(400);
        const [current]=await db.sql`SELECT credential_id FROM auth_credentials WHERE user_id=${a}`;
        expect(current.credential_id===old.credential_id).toBe(false);
        expect(await profile(replacement.page)).toEqual({status:401,user:null});
        await beginPin(replacement.page,server.origin);
        expect(await checkPin(replacement.page,pinA)).toBe(200);
        await replacement.page.waitForURL(/\/login$/);
        expect(await profile(replacement.page)).toEqual({status:200,user:a});
        const cookie=(await replacement.context.cookies()).find(c=>c.name==="pidra_session");
        if (!cookie) throw new Error("Expected an opaque fixture sign-in cookie");
        expect(cookie.httpOnly && cookie.secure).toBe(true);
        const [stored]=await db.sql`SELECT user_id FROM auth_sessions WHERE id=${await hashToken(cookie.value)}`;
        expect(stored.user_id).toBe(a);
      } finally { await browser.close(); }
    } finally { await server.close(); }
  } finally { await db.close(); }
},55000);
