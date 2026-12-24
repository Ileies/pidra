// Actual dashboard passkey and PIN with two test-only accounts, no registration or live providers.
import { expect, test } from "bun:test";
import type { BrowserContext, Page, Response as BrowserResponse } from "../dashboard/node_modules/playwright-core";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";
import { hashToken, SESSION_TTL_MS } from "../dashboard/src/lib/server/session-token";
import { createTenantAppRole } from "./fixtures/tenant-app-role";
import { createFixturePasskeys, type FixturePasskey } from "./fixtures/virtual-passkeys";

const dashboard = new URL("../dashboard/", import.meta.url).pathname;
const browserTest = process.env.PIDRA_TENANT_LOGIN_BROWSER === "1" ? test : test.skip;
const date = "2031-02-15";
const profile = "/api/offline/profile", snapshot = "/api/offline/snapshot";
const pinRoute = "/api/auth/pin/verify", challengeRoute = "/api/auth/webauthn/challenge", keyRoute = "/api/auth/webauthn/verify";
const devMode = { PIDRA_TENANT_LOCAL_FIXTURE:"1",VITE_PIDRA_LOCAL_PROFILE:"1",PIDRA_TENANT_LOGIN_FIXTURE:"1" };
const sessionCookie = "pidra_session";

async function startDashboard(url: string, credentialOwners: Record<string,string>) {
  const probe = Bun.listen({hostname:"127.0.0.1",port:0,socket:{data(){}}});
  const {port} = probe;
  probe.stop(true);
  const origin = `http://localhost:${port}`;
  const child = Bun.spawn([process.execPath,"--no-env-file","--bun","./node_modules/vite/bin/vite.js","dev",
    "--host","127.0.0.1","--port",String(port),"--strictPort"], {
    cwd:dashboard,stdout:"ignore",stderr:"pipe",
    env:{PATH:process.env.PATH ?? "",HOME:process.env.HOME ?? "",DATABASE_URL:url,SKILLS_BRIDGE_URL:"http://127.0.0.1:1",
      ...devMode,AUTH_RP_ID:"localhost",AUTH_ORIGIN:origin,PIDRA_TENANT_LOGIN_CREDENTIALS:JSON.stringify(credentialOwners)},
  });
  const stderr = new Response(child.stderr).text();
  const close = async () => {
    if (child.exitCode === null) child.kill();
    await child.exited;
    await stderr;
  };
  for (let i = 0; i < 120 && child.exitCode === null; i++) {
    // Resolve the readiness probe over the exact listen address; Chrome authenticates at localhost.
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/health`, {signal:AbortSignal.timeout(1000)})).ok) return {origin,close};
    } catch { /* Dev compilation runs on the first request. */ }
    await Bun.sleep(100);
  }
  await close();
  throw new Error("Synthetic localhost login dashboard did not start");
}

async function beginPasskey(page: Page, origin: string, passkey: FixturePasskey) {
  const trace: string[] = [];
  const authStatus = (response: BrowserResponse) => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith("/api/auth/") || response.status() >= 400) trace.push(`${response.status()} ${path}`);
  };
  page.on("response",authStatus);
  try {
    await page.goto(`${origin}/login?redirect=/${date}`);
    await page.waitForLoadState("networkidle"); // SSR exposes the button before the cold dev client attaches it.
    await passkey.install(page);
    const verified = page.waitForResponse((response) => new URL(response.url()).pathname === keyRoute);
    await page.getByRole("button",{name:"Sign in with passkey"}).click();
    const response = await verified;
    expect(response.status()).toBe(200);
    expect((await response.headerValues("set-cookie")).some((header) => header.startsWith(sessionCookie+"="))).toBe(false);
    await page.getByPlaceholder("PIN").waitFor();
  } catch (cause) {
    const message = await page.getByRole("alert").allTextContents();
    throw new Error(`Passkey step did not finish; requests: ${trace.join(", ")}; UI: ${message.join(", ")}`,{cause});
  } finally { page.off("response",authStatus); }
}

async function submitPin(tab: Page, pin: string): Promise<BrowserResponse> {
  const result = tab.waitForResponse((response) => new URL(response.url()).pathname === pinRoute);
  await tab.getByPlaceholder("PIN").fill(pin);
  await tab.getByRole("button",{name:"Continue",exact:true}).click();
  return result;
}

async function api(tab: Page, path: string, owner?: string) {
  return tab.evaluate(async ({path,owner}) => {
    const response = await fetch(path,{headers:owner?{"x-pidra-offline-profile":owner}:{}});
    return {status:response.status,body:await response.text(),tag:response.headers.get("x-pidra-offline-profile"),
      cache:response.headers.get("cache-control")};
  },{path,owner});
}

async function inspectCookie(context: BrowserContext, origin: string, login: BrowserResponse) {
  expect(login.status()).toBe(200);
  const header = (await login.headerValues("set-cookie")).find((item) => item.startsWith(sessionCookie+"=")) ?? "";
  expect(/;\s*Max-Age=2592000(?:;|$)/i.test(header)).toBe(true);
  expect(/;\s*Secure(?:;|$)/i.test(header) && /;\s*HttpOnly(?:;|$)/i.test(header)).toBe(true);
  const cookie = (await context.cookies(origin)).find((value) => value.name === sessionCookie);
  if (!cookie) throw new Error("Browser did not retain the localhost session cookie");
  const {value:raw,...metadata} = cookie;
  expect(metadata).toMatchObject({name:sessionCookie,httpOnly:true,secure:true,path:"/",sameSite:"Lax"});
  expect(/^[A-Za-z0-9_-]{43}$/.test(raw)).toBe(true);
  const ttl = cookie.expires * 1000 - Date.now();
  expect(Math.abs(ttl - SESSION_TTL_MS)).toBeLessThan(8000);
  return {raw,digest:await hashToken(raw)};
}

browserTest("two normal localhost passkey-and-PIN sign-ins mint scoped opaque sessions and fence the old tab", async () => {
  const admin = process.env.PIDRA_TEST_DATABASE_URL;
  if (!admin) throw new Error("Run through bun run test:db");
  const fixture = await createLegacyDatabase(admin);
  const first = {id:crypto.randomUUID(),email:"azure@example.test",pin:"429371",report:"Azure private sign-in briefing"};
  const second = {id:crypto.randomUUID(),email:"copper@example.test",pin:"753216",report:"Copper private sign-in briefing"};
  try {
    const roles = await makeFixtureSessionRoles(fixture.sql);
    const migrations = await readMigrations();
    await runMigrations(fixture.sql,migrations,{through:1});
    await fixture.sql`INSERT INTO public.users (id,email,email_verified_at,role) VALUES (${first.id},${first.email},now(),'admin')`;
    await runMigrations(fixture.sql,migrations,{through:11,owner:first,enforce:true,sessionRoles:roles});
    await fixture.sql`INSERT INTO public.users (id,email,email_verified_at) VALUES (${second.id},${second.email},now())`;
    const login = await createTenantAppRole(fixture,{
      auth_sessions:["INSERT"],daily_reports:["SELECT"],notes:["SELECT"],note_revisions:["SELECT"],note_loads:["SELECT"],
      extractions:["SELECT"],raw_items:["SELECT"],feedback_events:["SELECT"],contacts:["SELECT"],
      context_builder_indexed_items:["SELECT"],context_builder_runs:["SELECT"],context_corrections:["SELECT"],
      active_topics:["SELECT"],pipeline_runs:["SELECT"],report_actions:["SELECT"],notification_reads:["SELECT","INSERT"],
    });
    await fixture.sql.unsafe(`GRANT ${roles.execute} TO ${login.role} WITH INHERIT TRUE, SET FALSE`);
    await fixture.sql.unsafe(`GRANT SELECT (id,user_id,credential_id,rp_id,public_key,counter,transports),
      UPDATE (counter,last_used_at) ON public.auth_credentials TO ${login.role}`);
    await fixture.sql.unsafe(`GRANT SELECT (user_id,pin_hash) ON public.auth_pin TO ${login.role}`);
    await fixture.sql.unsafe(`GRANT SELECT (id,status,email_verified_at,deleted_at) ON public.users TO ${login.role}`);
    expect(await fixture.sql`SELECT has_any_column_privilege(${login.role},'public.auth_sessions','SELECT,UPDATE')
      OR has_table_privilege(${login.role},'public.auth_sessions','DELETE') AS broad`).toEqual([{broad:false}]);

    const { chromium } = await import(Bun.resolveSync("playwright-core",dashboard)) as typeof import("../dashboard/node_modules/playwright-core");
    const executablePath = process.env.PIDRA_CHROME ?? ["google-chrome","google-chrome-stable","chromium"].map((name) => Bun.which(name)).find(Boolean);
    if (!executablePath) throw new Error("No Chromium for the localhost WebAuthn test");
    const browser = await chromium.launch({executablePath,headless:true});
    try {
      const accounts = [first,second];
      const passkeys = await createFixturePasskeys(browser,accounts);
      const credentialOwners: Record<string,string> = {};
      for (let index = 0; index < accounts.length; index++) {
        const reader = accounts[index], passkey = passkeys[index];
        credentialOwners[passkey.id] = reader.id;
        await fixture.sql`INSERT INTO public.auth_credentials (user_id,credential_id,rp_id,public_key)
          VALUES (${reader.id},${passkey.id},'localhost',${passkey.publicKey})`;
        await fixture.sql`INSERT INTO public.auth_pin (user_id,pin_hash)
          VALUES (${reader.id},${await Bun.password.hash(reader.pin,{algorithm:"argon2id"})})`;
        const structured = {version:2,date,news:[],intel:[],alsoNoted:[],
          personal:[{urgency:"normal",entries:[{md:reader.report,refIds:[]}]}]};
        await fixture.sql`INSERT INTO public.daily_reports (user_id,report_date,full_report,short_summary,report_json)
          VALUES (${reader.id},${date},${reader.report},${reader.report},(${JSON.stringify(structured)}::text)::jsonb)`;
      }
      const sessions = () => fixture.sql`SELECT user_id,id,round(extract(epoch FROM expires_at-created_at))::int AS ttl
        FROM public.auth_sessions`;
      const server = await startDashboard(login.url,credentialOwners);
      try {
        const post = (path: string, origin: string|undefined, body = {}) => fetch(server.origin+path,{method:"POST",
          headers:{"content-type":"application/json",...(origin?{origin}:{})},body:JSON.stringify(body)});
        // The dashboard's cross-site guard answers before the fixture mode is even looked at.
        for (const path of [challengeRoute,keyRoute,pinRoute]) {
          expect((await post(path,undefined)).status).toBe(403);
          expect((await post(path,"http://outside.test")).status).toBe(403);
        }
        expect((await fetch(server.origin+"/setup",{redirect:"manual"})).status).toBe(404);
        for (const path of ["/api/auth/register/challenge","/api/auth/register/verify","/api/auth/pin/set","/api/auth/logout"]) {
          expect((await post(path,server.origin)).status).toBe(404);
        }
        expect((await post(pinRoute,server.origin,{pin:first.pin})).status).toBe(401);

        const context = await browser.newContext();
        context.setDefaultTimeout(12_000);
        try {
          const tabA = await context.newPage();
          await beginPasskey(tabA,server.origin,passkeys[0]);
          expect((await context.cookies(server.origin)).some((item) => item.name === sessionCookie)).toBe(false);
          expect(await sessions()).toEqual([]);
          expect(await api(tabA,profile)).toMatchObject({status:401,tag:null,cache:"private, no-store"});
          for (const incorrect of ["000000",second.pin]) {
            expect((await submitPin(tabA,incorrect)).status()).toBe(401);
            await tabA.getByRole("alert").getByText("Incorrect PIN.",{exact:true}).waitFor();
            expect(await sessions()).toEqual([]);
          }
          const cookieA = await inspectCookie(context,server.origin,await submitPin(tabA,first.pin));
          await tabA.getByText(first.report,{exact:true}).waitFor();
          expect(await tabA.getByText(second.report).count()).toBe(0);
          expect((await tabA.evaluate(() => document.cookie)).includes(cookieA.raw)).toBe(false);
          expect(await sessions()).toEqual([{user_id:first.id,id:cookieA.digest,ttl:2_592_000}]);
          const aIdentity = await api(tabA,profile);
          expect(aIdentity).toMatchObject({status:200,tag:first.id,cache:"private, no-store"});
          expect(JSON.parse(aIdentity.body).user).toBe(first.id);

          const tabB = await context.newPage();
          await beginPasskey(tabB,server.origin,passkeys[1]);
          expect(await sessions()).toHaveLength(1);
          expect((await context.cookies(server.origin)).find((item) => item.name===sessionCookie)?.value === cookieA.raw).toBe(true);
          expect((await submitPin(tabB,first.pin)).status()).toBe(401);
          await tabB.getByRole("alert").getByText("Incorrect PIN.",{exact:true}).waitFor();
          const cookieB = await inspectCookie(context,server.origin,await submitPin(tabB,second.pin));
          expect(cookieB.raw !== cookieA.raw).toBe(true);
          await tabB.getByText(second.report,{exact:true}).waitFor();
          expect(await tabB.getByText(first.report).count()).toBe(0);
          expect((await tabB.evaluate(() => document.cookie)).includes(cookieB.raw)).toBe(false);
          const stored = await sessions();
          expect(stored).toHaveLength(2);
          expect(stored).toContainEqual({user_id:second.id,id:cookieB.digest,ttl:2_592_000});
          expect(JSON.stringify(stored).includes(cookieA.raw) || JSON.stringify(stored).includes(cookieB.raw)).toBe(false);
          const bIdentity = await api(tabB,profile);
          expect(bIdentity).toMatchObject({status:200,tag:second.id,cache:"private, no-store"});
          expect(JSON.parse(bIdentity.body).user).toBe(second.id);
          const bSnapshot = await api(tabB,snapshot,second.id);
          expect(bSnapshot).toMatchObject({status:200,tag:second.id,cache:"private, no-store"});
          expect(bSnapshot.body).toContain(second.report);
          expect(bSnapshot.body).not.toContain(first.report);

          expect(await api(tabA,snapshot,first.id)).toEqual({status:409,body:'{"error":"profile_changed"}',tag:null,cache:"private, no-store"});
          await tabA.bringToFront();
          await tabA.getByText(first.report,{exact:true}).waitFor({state:"hidden"});
          expect(await tabA.getByText(second.report).count()).toBe(0);
          const logoutStatus = await tabB.evaluate(async () => (await fetch("/api/auth/logout",{method:"POST"})).status);
          expect(logoutStatus).toBe(404);
          await fixture.sql`DELETE FROM public.auth_sessions WHERE id=${cookieB.digest}`;
          expect(await api(tabB,snapshot,second.id)).toEqual({status:401,body:'{"error":"unauthorized"}',tag:null,cache:"private, no-store"});
          expect(await sessions()).toEqual([{user_id:first.id,id:cookieA.digest,ttl:2_592_000}]);
        } finally { await context.close(); }
      } finally { await server.close(); }
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
}, 55_000);
