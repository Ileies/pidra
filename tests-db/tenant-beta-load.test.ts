// Opt-in constrained 100-reader acceptance, not a routine performance/load suite.
// The only real service is a disposable loopback Postgres; transports are worker-local mocks.
import { expect, test } from "bun:test";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";
import { createTenantAppRole } from "./fixtures/tenant-app-role";

const loadTest = process.env.PIDRA_TENANT_BETA_LOAD === "1" ? test : test.skip;
const day = "2031-02-03";
const count = 100;
type Member = {user:string;personalMailbox:string;newsletterMailbox:string;marker:string};
type Published = {
  id:string; user_id:string; full_report:string|null; web_searches_run:number|null;
  scheduled_run_id:string|null; run_id:string; job_state:string; run_state:string;
};
const workerPath = new URL("./fixtures/beta-load-worker.ts",import.meta.url).pathname;

async function runWorker(mode: "drain"|"restart", url: string, members: Member[]) {
  const child = Bun.spawn([process.execPath,"--no-env-file",workerPath,mode],{
    stdout:"pipe",stderr:"pipe",
    // No inherited Google, mail, search or model credentials. The worker rejects non-fixture DSNs.
    env:{
      DATABASE_URL:url,PIDRA_BETA_LOAD_ACCOUNTS:JSON.stringify(members),PIDRA_TENANT_SCHEDULER_FIXTURE:"1",
      PIDRA_TENANT_EXTRACTION_FIXTURE:"1",PIDRA_TENANT_IMAP_FIXTURE:"1",PIDRA_TENANT_CALENDAR_FIXTURE:"1",
    },
  });
  const watchdog = setTimeout(() => child.kill("SIGKILL"),25000);
  try {
    const [stdout,stderr,code] = await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
    if (code !== 0) throw new Error(`Local beta ${mode} worker failed: ${stderr.trim().slice(0,300) || child.signalCode || code}`);
    return JSON.parse(stdout.trim()) as Record<string,string|number>;
  } finally { clearTimeout(watchdog); }
}

loadTest("100 isolated scheduled briefings with bounded local workers and no restart duplicates",async () => {
  const endpoint = process.env.PIDRA_TEST_DATABASE_URL;
  if (!endpoint) throw new Error("Run this fixture with bun run test:db");
  const fixture = await createLegacyDatabase(endpoint);
  const sql = fixture.sql;
  try {
    const members = Array.from({length:count},(_,i): Member => ({
      user:crypto.randomUUID(),personalMailbox:crypto.randomUUID(),newsletterMailbox:crypto.randomUUID(),
      marker:`[LOCAL-${String(i+1).padStart(3,"0")}]`,
    }));
    const metadata = new Map(members.map((member)=>[member.user,member.marker]));
    const owner = {id:members[0].user,email:"load-reader-1@example.test"};
    const migrations = await readMigrations();
    await runMigrations(sql,migrations,{through:1});
    await sql`INSERT INTO public.users (id,email,email_verified_at,role) VALUES (${owner.id},${owner.email},now(),'admin')`;
    await runMigrations(sql,migrations,{through: 23,owner,enforce:true,sessionRoles:await makeFixtureSessionRoles(sql)});
    // Small sequential transactions for fixtures. No extra concurrent workload or credential reader.
    for (let i = 0; i < members.length; i += 5) {
      await sql.begin(async (tx) => {
        for (const [offset,member] of members.slice(i,i+5).entries()) {
          const index = i+offset;
          if (index > 0) {
            await tx`INSERT INTO public.users (id,email,email_verified_at)
              VALUES (${member.user},${`load-reader-${index+1}@example.test`},now())`;
          }
          await tx`INSERT INTO public.email_accounts (id,user_id,label,host,account_user,password,kind,"ignore") VALUES
            (${member.personalMailbox},${member.user},'Fictional Inbox','mailbox.example.test','personal@example.test',
              'synthetic-not-a-credential','personal','[]'),
            (${member.newsletterMailbox},${member.user},'Fictional Newsletters','mailbox.example.test','digest@example.test',
              'synthetic-not-a-credential','news','[]')`;
          await tx`INSERT INTO public.newsletter_sender_rules (user_id,match_kind,pattern,source_name)
            VALUES (${member.user},'address','fixture@digest.example.test','Fixture Digest')`;
        }
      });
    }
    const role = await createTenantAppRole(fixture,{
      jobs:["SELECT","INSERT","UPDATE"],pipeline_runs:["SELECT","INSERT","UPDATE"],pipeline_run_steps:["SELECT","INSERT","UPDATE"],
      daily_reports:["SELECT","INSERT","UPDATE"],raw_items:["SELECT","INSERT"],extractions:["SELECT","INSERT","UPDATE","DELETE"],
      notes:["SELECT"],note_loads:["INSERT"],contacts:["SELECT"],source_quality:["SELECT"],prompt_versions:["SELECT"],
      newsletter_sender_rules:["SELECT"],rss_feeds:["SELECT"],ingest_drops:["SELECT","INSERT","DELETE"],imap_mailbox_checkpoints:["SELECT","INSERT","UPDATE"],
    });
    await sql.unsafe(`GRANT SELECT (id,status,email_verified_at,deleted_at) ON TABLE public.users TO ${role.role}`);
    await sql.unsafe(`GRANT SELECT (id,user_id,account_user,kind,"ignore",custom_instructions,created_at)
      ON TABLE public.email_accounts TO ${role.role}`);
    await sql.unsafe(`GRANT UPDATE (run_date,source_type,source_name,raw_content,received_at) ON TABLE public.raw_items TO ${role.role}`);
    expect(await sql<{brave_access:boolean}[]>`SELECT has_table_privilege(${role.role}, 'public.brave_daily_usage', 'SELECT,INSERT,UPDATE') AS brave_access`)
      .toEqual([{brave_access:false}]);

    const size = async () => Number((await sql`SELECT pg_database_size(current_database())::bigint AS bytes`)[0].bytes);
    const initialBytes = await size();
    const drain = await runWorker("drain",role.url,members);
    expect(drain).toMatchObject({
      mode:"drain",enqueued:count,completed:count,modelCalls:400,
      transportOpenTransactions:0,synthesisOpenTransactions:0,
    });

    const reports = () => sql<Published[]>`
      SELECT d.id,d.user_id,d.full_report,d.web_searches_run,d.scheduled_run_id,j.run_id,
        j.status AS job_state,r.status AS run_state
      FROM public.daily_reports AS d
      JOIN public.jobs AS j ON j.user_id=d.user_id AND j.run_date=d.report_date
      JOIN public.pipeline_runs AS r ON r.user_id=j.user_id AND r.run_date=j.run_date AND r.id=j.run_id
      WHERE d.report_date=${day} ORDER BY d.user_id`;
    const beforeRestart = await reports();
    expect(beforeRestart).toHaveLength(count);
    expect(new Set(beforeRestart.map((row)=>row.user_id))).toEqual(new Set(metadata.keys()));
    for (const row of beforeRestart) {
      expect([row.job_state,row.run_state,row.web_searches_run]).toEqual(["completed","completed",0]);
      expect(row.scheduled_run_id).toBe(row.run_id);
      const markers = [...new Set([...(row.full_report ?? "").matchAll(/\[LOCAL-\d{3}\]/g)].map((match)=>match[0]))];
      expect(markers).toEqual([metadata.get(row.user_id)!]);
    }
    expect(await sql<{source_type:string;rows:number;owners:number;remote_ids:number}[]>`
      SELECT source_type,count(*)::int AS rows,count(DISTINCT user_id)::int AS owners,count(DISTINCT message_id)::int AS remote_ids
      FROM public.raw_items WHERE run_date=${day} GROUP BY source_type ORDER BY source_type`)
      .toEqual(["calendar","newsletter","personal_email"].map((source_type)=>({ source_type,rows:100,owners:100,remote_ids:1 })));
    expect(await sql<{n:number}[]>`SELECT count(*)::int AS n FROM public.imap_mailbox_checkpoints`).toEqual([{n:200}]);

    // This is a different Bun process and connection pool, not an in-memory replay.
    const restart = await runWorker("restart",role.url,members);
    expect(restart).toMatchObject({
      mode:"restart",alreadyEnqueued:count,skipped:count,verifiedReports:count,modelCalls:0,
    });
    const identities = (rows: Awaited<ReturnType<typeof reports>>) => rows.map(({id,user_id,run_id})=>({id,user_id,run_id}));
    expect(identities(await reports())).toEqual(identities(beforeRestart));
    expect(await sql<{jobs:number;runs:number;reports:number;brave_rows:number}[]>`
      SELECT (SELECT count(*) FROM public.jobs)::int AS jobs,
             (SELECT count(*) FROM public.pipeline_runs)::int AS runs,
             (SELECT count(*) FROM public.daily_reports)::int AS reports,
             (SELECT count(*) FROM public.brave_daily_usage)::int AS brave_rows`)
      .toEqual([{jobs:100,runs:100,reports:100,brave_rows:0}]);

    console.log(JSON.stringify({drain,restart,fixtureDatabaseGrowthBytes:(await size())-initialBytes,
      verifiedAccountTags:metadata.size,calendarSnapshots:100,mailSnapshots:200,globalSearchRows:0}));
  } finally { await fixture.close(); }
},55000);
