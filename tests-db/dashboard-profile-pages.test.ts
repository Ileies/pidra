// Actual scheduled private worker, browser UI, and offline reload against one throwaway database.
import { expect, test } from "bun:test";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";
import { createTenantAppRole } from "./fixtures/tenant-app-role";
import { preparePrivateBriefingJobs } from "./fixtures/private-briefing-jobs";
import { addAndEditOffline, assertBothOfflineNotesReplayed, seedUntouchedLegacyOutbox, syncSecondOfflineNote, watchOfflineNoteUpload } from "./fixtures/profile-new-notes";
import { hashToken, randomToken } from "../dashboard/src/lib/server/session-token";

const dashboard = new URL("../dashboard/", import.meta.url).pathname;
const browserTest = process.env.PIDRA_PROFILE_PAGES_BROWSER === "1" ? test : test.skip;
const reportDate = "2031-02-03";
const progressDate = "2031-02-12";
const MARK = {
  first: { report: "Azure private briefing", note: "Azure standing note", raw: "Azure private raw content", source: "Azure source card" },
  second: { report: "Copper private briefing", note: "Copper standing note", raw: "Copper private raw content", source: "Copper source card" },
  edited: "Azure queued edit",
};

async function serve(database: string) {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  const origin = `http://127.0.0.1:${port}`;
  const processHandle = Bun.spawn([
    process.execPath, "--no-env-file", "--bun", "./node_modules/vite/bin/vite.js", "dev",
    "--host", "127.0.0.1", "--port", String(port), "--strictPort",
  ], {
    cwd: dashboard, stdout: "ignore", stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DATABASE_URL: database,
      SKILLS_BRIDGE_URL: "http://127.0.0.1:1", PIDRA_TENANT_LOCAL_FIXTURE: "1", VITE_PIDRA_LOCAL_PROFILE: "1",
    },
  });
  const logs = new Response(processHandle.stderr).text();
  const close = async () => {
    if (processHandle.exitCode === null) processHandle.kill();
    await processHandle.exited;
    return logs;
  };
  for (let i = 0; i < 150 && processHandle.exitCode === null; i++) {
    try { if ((await fetch(origin + "/api/health", { signal: AbortSignal.timeout(1500) })).ok) return { origin, close }; }
    catch { /* Vite compiles the dashboard on first request. */ }
    await Bun.sleep(100);
  }
  await close();
  throw new Error("Local profile Vite fixture did not start");
}

browserTest("real briefing and notes UI keeps offline data and queued edits with their verified account", async () => {
  const admin = process.env.PIDRA_TEST_DATABASE_URL;
  if (!admin) throw new Error("Run through bun run test:db");
  const db = await createLegacyDatabase(admin);
  try {
    const roles = await makeFixtureSessionRoles(db.sql);
    const migrations = await readMigrations();
    await runMigrations(db.sql, migrations, { through:1 });
    const owner = { id: crypto.randomUUID(), email: "first@example.test" };
    await db.sql`INSERT INTO users (id,email,email_verified_at,role) VALUES (${owner.id},${owner.email},now(),'admin')`;
    await runMigrations(db.sql, migrations, { through:12,owner,enforce:true,sessionRoles:roles });
    const secondUser = crypto.randomUUID();
    await db.sql`INSERT INTO users (id,email,email_verified_at) VALUES (${secondUser},'second@example.test',now())`;
    async function seed(user: string, data: typeof MARK.first) {
      const token = randomToken(), raw = crypto.randomUUID(), extraction = crypto.randomUUID(), note = crypto.randomUUID();
      await db.sql`INSERT INTO auth_sessions (id,user_id,expires_at) VALUES (${await hashToken(token)},${user},now()+interval '10 min')`;
      await db.sql`INSERT INTO raw_items (id,user_id,run_date,source_type,source_name,raw_content)
        VALUES (${raw},${user},${reportDate},'personal_email','fixture',${`Subject: Synthetic\nFrom: Fixture\n\n${data.raw}`})`;
      await db.sql`INSERT INTO extractions (id,user_id,raw_item_id,run_date,extracted_json)
        VALUES (${extraction},${user},${raw},${reportDate},(${JSON.stringify({ headline: data.source })}::text)::jsonb)`;
      const structured = { version:2, date:reportDate, news:[], intel:[], alsoNoted:[],
        personal:[{ urgency:"normal", entries:[{ md:data.report, refIds:[extraction] }] }] };
      await db.sql`INSERT INTO daily_reports (user_id,report_date,full_report,short_summary,report_json)
        VALUES (${user},${reportDate},${data.report},${data.report},(${JSON.stringify(structured)}::text)::jsonb)`;
      await db.sql`INSERT INTO notes (id,user_id,scope,content) VALUES (${note},${user},'personal',${data.note})`;
      return { token, extraction, note };
    }
    const [first, second] = await Promise.all([seed(owner.id,MARK.first),seed(secondUser,MARK.second)]);
    const login = await createTenantAppRole(db, {
      daily_reports:["SELECT"], notes:["SELECT","INSERT","UPDATE"], note_revisions:["SELECT","INSERT"], note_loads:["SELECT"],
      extractions:["SELECT"], raw_items:["SELECT"], feedback_events:["SELECT"], contacts:["SELECT"],
      context_builder_indexed_items:["SELECT"], context_builder_runs:["SELECT"], context_corrections:["SELECT"],
      active_topics:["SELECT"], pipeline_runs:["SELECT"], report_actions:["SELECT"], notification_reads:["SELECT","INSERT"],
    });
    await db.sql.unsafe(`GRANT ${roles.execute} TO ${login.role} WITH INHERIT TRUE, SET FALSE`);
    expect(await db.sql`SELECT has_table_privilege(${login.role},'public.jobs','SELECT, INSERT, UPDATE') AS jobs,
      has_table_privilege(${login.role},'public.imap_mailbox_checkpoints','SELECT, INSERT, UPDATE') AS checkpoints`)
      .toEqual([{jobs:false,checkpoints:false}]);
    const server = await serve(login.url);
    try {
      const { chromium } = await import(Bun.resolveSync("playwright-core",dashboard)) as typeof import("../dashboard/node_modules/playwright-core");
      const executablePath = process.env.PIDRA_CHROME ?? ["google-chrome","google-chrome-stable","chromium"].map((name) => Bun.which(name)).find(Boolean);
      if (!executablePath) throw new Error("No Chrome for the profile page check");
      const browser = await chromium.launch({ executablePath,headless:true });
      try {
        const context = await browser.newContext();
        context.setDefaultTimeout(12_000);
        const apiCalls: string[] = [];
        const diagnostics: string[] = [];
        context.on("page", (page) => page.on("pageerror", (err) => diagnostics.push(err.message)));
        context.on("requestfailed", (request) => {
          const url = new URL(request.url());
          if (url.origin === server.origin && request.failure()?.errorText !== "net::ERR_ABORTED") {
            diagnostics.push(`${request.failure()?.errorText} ${url.pathname}${url.pathname.endsWith("/__data.json") ? url.search : ""}`);
          }
        });
        context.on("response", (response) => {
          const url = new URL(response.url());
          if (response.status() >= 400 && url.origin === server.origin) diagnostics.push(`${response.status()} ${url.pathname}`);
        });
        context.on("request", (request) => {
          const url = new URL(request.url());
          if (url.origin === server.origin && url.pathname.startsWith("/api/")) apiCalls.push(url.pathname);
        });
        const cookie = (value: string) => context.addCookies([{ name:"pidra_session",value,url:server.origin,httpOnly:true,sameSite:"Strict" }]);
        await cookie(first.token);
        const tabA = await context.newPage();
        const shell = await tabA.goto(server.origin + "/" + reportDate + "?play=1");
        const documentBody = await shell?.text();
        expect(documentBody).not.toContain(MARK.first.report);
        expect(documentBody).not.toContain(first.token);
        expect(await tabA.evaluate(() => document.cookie)).not.toContain(first.token);
        await tabA.getByText(MARK.first.report, { exact:true }).waitFor().catch(async (err) => {
          const content = await tabA.locator("body").innerText();
          throw new Error(`Briefing did not open: ${content}; requests: ${apiCalls.join(", ")}; diagnostics: ${diagnostics.join("; ")}`, {cause:err});
        });
        expect(await tabA.getByText(MARK.second.report).count()).toBe(0);
        await tabA.waitForFunction(() => !!navigator.serviceWorker.controller);
        await tabA.reload();
        await tabA.getByText(MARK.first.report, { exact:true }).waitFor();
        expect(await tabA.getByRole("button",{ name:"Play this briefing" }).count()).toBe(0);
        await tabA.getByRole("navigation", { name:"Day" }).getByRole("button").click();
        await tabA.getByRole("link").filter({ hasText:MARK.first.report }).waitFor();
        expect(await tabA.getByRole("link").filter({ hasText:MARK.second.report }).count()).toBe(0);
        await tabA.getByRole("navigation", { name:"Day" }).getByRole("button").click();
        await tabA.locator("[data-expandable]").click();
        await tabA.getByText(MARK.first.source, { exact:true }).waitFor();
        await tabA.getByRole("link",{ name:"Open the full detail page" }).click();
        await tabA.getByRole("button",{ name:"Fetch contents" }).click();
        await tabA.getByText(MARK.first.raw).waitFor();
        expect(await tabA.getByText(MARK.second.raw).count()).toBe(0);
        expect(await tabA.getByRole("button",{ name:"Summarise and go deeper" }).count()).toBe(0);
        await tabA.getByRole("link",{ name:"Notes",exact:true }).click(); // Warm this route module before offline navigation.
        await tabA.getByRole("button",{ name:MARK.first.note }).waitFor();
        await tabA.getByRole("link",{ name:"Briefings",exact:true }).click();
        await tabA.getByText(MARK.first.report,{ exact:true }).waitFor();
        await seedUntouchedLegacyOutbox(tabA);

        // The separate Dev worker needs one online visit to cache this route’s anonymous code.
        diagnostics.length = 0;
        await context.setOffline(true);
        await tabA.reload();
        await tabA.getByText(MARK.first.report,{ exact:true }).waitFor().catch(async (err) => {
          const metadata = await tabA.evaluate(async () => {
            const cache = await caches.open("pidra-local-fixture-shell-v1");
            return (await cache.keys()).map((entry) => entry.url).filter((url) => url.includes("__data.json"));
          });
          const failures = [...diagnostics.filter((line) => line.includes("__data.json")), ...diagnostics.slice(-12)];
          throw new Error(`Offline reload did not open: ${await tabA.locator("body").innerText()}; visited metadata: ${metadata}; diagnostics: ${failures.join("; ")}`, {cause:err});
        });
        expect(await tabA.getByText(MARK.second.report).count()).toBe(0);
        await tabA.getByRole("link",{ name:"Notes",exact:true }).click();
        await tabA.getByRole("button",{ name:MARK.first.note }).click();
        await tabA.getByRole("textbox",{ name:"Note content" }).fill(MARK.edited);
        await tabA.getByRole("button",{ name:"Save",exact:true }).click();
        await tabA.getByRole("button",{ name:MARK.edited }).waitFor();
        await tabA.getByText("Queued",{ exact:true }).waitFor();
        expect((await db.sql`SELECT content FROM notes WHERE id=${first.note}`)[0]?.content).toBe(MARK.first.note);
        await addAndEditOffline(tabA,"first");

        await cookie(second.token);
        await context.setOffline(false);
        await tabA.locator("[data-profile-phase=locked]").waitFor();
        expect(await tabA.getByText(MARK.edited).count()).toBe(0);
        const tabB = await context.newPage();
        await tabB.goto(server.origin + "/" + reportDate);
        await tabB.getByText(MARK.second.report,{ exact:true }).waitFor();
        expect(await tabB.getByText(MARK.first.report).count()).toBe(0);
        await tabB.goto(server.origin + "/" + reportDate + "/detail/" + first.extraction);
        await tabB.getByText("Items not found.",{ exact:true }).waitFor();
        expect(await tabB.getByText(MARK.first.source).count()).toBe(0);
        await tabB.getByRole("link",{ name:"Notes",exact:true }).click();
        await tabB.getByRole("button",{ name:MARK.second.note }).waitFor();
        expect(await tabB.getByText(MARK.edited).count()).toBe(0);
        expect(await tabB.getByText("Queued",{ exact:true }).count()).toBe(0);
        expect((await db.sql`SELECT content FROM notes WHERE id=${first.note}`)[0]?.content).toBe(MARK.first.note);
        await syncSecondOfflineNote(context,tabB,db.sql,secondUser);

        const firstUpload = watchOfflineNoteUpload(tabA,owner.id,"first");
        await cookie(first.token);
        await tabA.getByRole("button",{ name:"Reopen",exact:true }).click();
        await tabA.getByRole("button",{ name:MARK.edited }).waitFor();
        await assertBothOfflineNotesReplayed(tabA,db.sql,owner.id,secondUser,firstUpload);
        await tabB.locator("[data-profile-phase=locked]").waitFor();
        expect(await tabB.getByText(MARK.second.note).count()).toBe(0);
        expect(await db.sql`SELECT content FROM notes WHERE id IN (${first.note},${second.note}) ORDER BY content`).toEqual([
          { content:MARK.edited }, { content:MARK.second.note },
        ]);
        expect(await db.sql`SELECT user_id FROM note_revisions WHERE note_id=${first.note}`).toEqual([{ user_id:owner.id }]);
        expect(await tabA.evaluate(async () => {
          const entries = (await Promise.all((await caches.keys()).map(async (key) => (await caches.open(key)).keys()))).flat();
          return entries.map((request) => new URL(request.url).pathname).filter((path) =>
            /^\/api\/(?:extractions|notes|search|offline\/(?:snapshot|profile))\b/.test(path)
              || path.includes("/env/private/"),
          );
        })).toEqual([]);
        expect(apiCalls.filter((path) => /\/(assistant|report-audio|pipeline|push|actions|nav-badges)\b/.test(path))).toEqual([]);

        // The existing report page follows two real scheduled private runs with identical incoming
        // message IDs. A queued job is not exposed to the browser as a running pipeline.
        const jobs = await preparePrivateBriefingJobs(db,{id:owner.id,marker:"Azure"},{id:secondUser,marker:"Copper"},progressDate);
        const aText = jobs.draftText("Azure"), bText = jobs.draftText("Copper");
        const aCalendar = jobs.calendarText("Azure"), bCalendar = jobs.calendarText("Copper");
        const statuses = () => db.sql`SELECT user_id,status FROM jobs WHERE run_date=${progressDate} ORDER BY user_id`;
        const expectedStatuses = (first:string, second:string) => [
          {user_id:owner.id,status:first}, {user_id:secondUser,status:second},
        ].sort((a,b) => a.user_id.localeCompare(b.user_id));
        let firstRun: ReturnType<typeof jobs.first> | undefined, secondRun: ReturnType<typeof jobs.second> | undefined;
        try {
          await expect(jobs.secondTooEarly()).resolves.toBe("not_due");
          await expect(jobs.enqueueFirst()).resolves.toBe("queued");
          await expect(jobs.enqueueSecond()).resolves.toBe("queued");
          expect(await statuses()).toEqual(expectedStatuses("queued","queued"));
          expect(await db.sql`SELECT id FROM pipeline_runs WHERE run_date=${progressDate}`).toEqual([]);
          await tabA.bringToFront();
          // Arm the listener before navigation: when no run exists, the page stops after one poll.
          const [queuedPoll] = await Promise.all([tabA.waitForResponse((response) => {
            const url = new URL(response.url());
            return url.pathname === "/api/pipeline/status" && url.searchParams.get("date") === progressDate
              && response.status() === 200;
          }), tabA.goto(server.origin + "/" + progressDate)]);
          expect(await queuedPoll.json()).toEqual({hasReport:false,run:null});
          await tabA.getByText(/^No report for /).waitFor();
          expect(await tabA.getByText("The pipeline is running.",{exact:true}).count()).toBe(0);

          firstRun = jobs.first();
          expect(await Promise.race([jobs.firstReady.then(()=>true), Bun.sleep(4000).then(()=>false)])).toBe(true);
          expect(await statuses()).toEqual(expectedStatuses("running","queued"));
          await expect(jobs.first()).resolves.toBe("no_queued_job");
          expect(await db.sql`SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE usename=${jobs.role} AND xact_start IS NOT NULL`).toEqual([{count:0}]);
          apiCalls.length = 0;
          diagnostics.length = 0;
          await tabA.bringToFront();
          await tabA.goto(server.origin + "/" + progressDate);
          await tabA.getByText("The pipeline is running.",{exact:true}).waitFor().catch(async (error) => {
            throw new Error(`Pending report missing; body=${await tabA.locator("body").innerText()}; diagnostics=${diagnostics.slice(-10)}`,{cause:error});
          });
          expect(await tabA.getByRole("button",{name:"Run pipeline now"}).count()).toBe(0);
          secondRun = jobs.second();
          const sourcesReady = Promise.all([jobs.mailReady,jobs.calendarReady]).then(()=>true);
          expect(await Promise.race([sourcesReady,secondRun.then(()=>false),Bun.sleep(4000).then(()=>false)])).toBe(true);
          expect(await statuses()).toEqual(expectedStatuses("running","running"));
          expect(await db.sql`SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE usename=${jobs.role} AND xact_start IS NOT NULL`).toEqual([{count:0}]);
          jobs.releaseMail();
          await expect(secondRun).resolves.toBe("completed");
          expect(await statuses()).toEqual(expectedStatuses("running","completed"));
          expect(await db.sql`SELECT user_id,status FROM pipeline_runs WHERE run_date=${progressDate} AND user_id=${owner.id}`)
            .toEqual([{user_id:owner.id,status:"running"}]);
          expect(await db.sql`SELECT id FROM daily_reports WHERE user_id=${owner.id} AND report_date=${progressDate}`).toEqual([]);
          const separateDevice = await browser.newContext();
          try {
            await separateDevice.addCookies([{name:"pidra_session",value:second.token,url:server.origin,httpOnly:true,sameSite:"Strict"}]);
            const secondPage = await separateDevice.newPage();
            await secondPage.bringToFront();
            await secondPage.goto(server.origin + "/" + progressDate);
            await secondPage.getByText(bText,{exact:true}).waitFor({timeout:12_000});
            expect(await secondPage.getByText(aText).count()).toBe(0);
            await secondPage.getByText(bCalendar,{exact:true}).waitFor();
            expect(await secondPage.getByText(aCalendar,{exact:true}).count()).toBe(0);
            expect(await secondPage.getByText("The pipeline is running.").count()).toBe(0);
            expect(await secondPage.getByText(jobs.unavailable,{exact:true}).count()).toBe(0);

            await tabA.bringToFront();
            let fullNavigations = 0;
            tabA.on("framenavigated", (frame) => { if (frame === tabA.mainFrame()) fullNavigations++; });
            jobs.release();
            await expect(firstRun).resolves.toBe("completed");
            expect(await statuses()).toEqual(expectedStatuses("completed","completed"));
            await expect(jobs.enqueueFirst()).resolves.toBe("already_enqueued");
            await expect(jobs.enqueueSecond()).resolves.toBe("already_enqueued");
            await tabA.getByText(aText,{exact:true}).waitFor({timeout:15_000});
            expect(fullNavigations).toBe(0);
            expect(await tabA.getByText(bText).count()).toBe(0);
            expect(await secondPage.getByText(aText).count()).toBe(0);
            await tabA.getByText(aCalendar,{exact:true}).waitFor();
            expect(await tabA.getByText(bCalendar,{exact:true}).count()).toBe(0);
            const warning = tabA.getByRole("alert").filter({hasText:jobs.unavailable});
            await warning.waitFor();
            expect(await warning.innerText()).toContain("could not be reached");
            expect(await warning.innerText()).not.toContain(jobs.failureDetail);
            expect(await warning.innerText()).not.toContain(jobs.failureCode);

            const rows = await db.sql`SELECT d.user_id, d.full_report, d.report_json, d.items_included, r.status,r.step_errors,
                r.id AS exact_run_id, j.run_id AS job_run_id, d.scheduled_run_id
              FROM daily_reports d JOIN pipeline_runs r ON r.user_id=d.user_id AND r.run_date=d.report_date
              LEFT JOIN jobs j ON j.user_id=d.user_id AND j.run_date=d.report_date AND j.kind='private_briefing'
              WHERE d.report_date=${progressDate}`;
            expect(rows).toHaveLength(2);
            for (const [mine, other, ownText, deniedText] of [[owner.id,secondUser,aText,bText],[secondUser,owner.id,bText,aText]]) {
              const row = rows.find((entry)=>entry.user_id === mine)!;
              const [allowed, forbidden] = await Promise.all([jobs.allowedSameDay(mine),jobs.allowedSameDay(other)]);
              expect(row).toMatchObject({status:"completed",items_included:2,report_json:{version:2},
                job_run_id:row.exact_run_id,scheduled_run_id:row.exact_run_id});
              expect(row.full_report).toContain(ownText);
              expect(row.full_report).not.toContain(deniedText);
              expect(row.full_report).not.toContain("<!--SYSTEM");
              const ingestErrors = (row.step_errors ?? []).filter((entry: {step:string}) => entry.step === "phase1");
              expect(ingestErrors.map((entry: {error:string}) => entry.error))
                .toEqual(mine === owner.id ? [`imap:${jobs.unavailable}: ${jobs.failureCode}`] : []);
              expect(JSON.stringify(row.step_errors ?? [])).not.toContain(jobs.failureDetail);
              expect(ingestErrors.every((entry: {stack?:string}) => !entry.stack)).toBe(true);
              for (const {id} of forbidden) expect(row.full_report).not.toContain(id);
              expect(row.report_json.intel[0].entries[0].refIds).toEqual([allowed.find((e)=>e.source_type === "newsletter")!.id]);
              expect(row.report_json.personal[0].entries[0].refIds).toEqual([allowed.find((e)=>e.source_type === "personal_email")!.id]);
            }
            const mail = await db.sql`SELECT message_id,count(*)::int AS copies,count(DISTINCT user_id)::int AS owners
              FROM raw_items WHERE run_date=${progressDate} AND source_type IN ('newsletter','personal_email')
              GROUP BY message_id ORDER BY message_id`;
            expect(mail).toEqual(jobs.messageIds.map((message_id)=>({message_id,copies:2,owners:2})));
            await jobs.checkSuccessfulMailboxes();
            const selection = await db.sql`SELECT gate_reason,included_in_report,count(*)::int AS n
              FROM extractions WHERE run_date=${progressDate} GROUP BY gate_reason,included_in_report ORDER BY gate_reason`;
            expect(selection).toEqual([
              {gate_reason:"passed",included_in_report:true,n:4},
              {gate_reason:"spam",included_in_report:false,n:2},
            ]);
            expect(apiCalls.filter((path) => path === "/api/pipeline/status").length).toBeGreaterThanOrEqual(2);
            expect(apiCalls.filter((path) => path.startsWith("/api/pipeline/") && path !== "/api/pipeline/status")).toEqual([]);
            expect(await tabA.evaluate(async () => {
              const entries = (await Promise.all((await caches.keys()).map(async (key) => (await caches.open(key)).keys()))).flat();
              return entries.filter((req) => new URL(req.url).pathname === "/api/pipeline/status").length;
            })).toBe(0);
          } finally { await separateDevice.close(); }
        } finally {
          jobs.release();
          jobs.releaseMail();
          await Promise.allSettled([firstRun,secondRun]);
          jobs.restore();
        }
      } finally { await browser.close(); }
    } finally { await server.close(); }
  } finally { await db.close(); }
}, 90_000);
