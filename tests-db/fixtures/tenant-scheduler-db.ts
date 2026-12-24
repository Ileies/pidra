// Shared restricted throwaway scheduler database and fresh fixture-worker process for each command.
import { afterAll } from "bun:test";
import { createLegacyDatabase } from "../../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../../scripts/migrations/session-roles";
import { requireTenantId } from "../../src/db/tenant-id";
import { createTenantAppRole } from "./tenant-app-role";

const fixture = await createLegacyDatabase(process.env.PIDRA_TEST_DATABASE_URL ?? "");
afterAll(fixture.close);
const {sql} = fixture;
const migrations = await readMigrations();
await runMigrations(sql,migrations,{through:1});
const a = requireTenantId(crypto.randomUUID()), b = requireTenantId(crypto.randomUUID());
const owner = {id:a,email:"scheduler-a@example.test"};
await sql`INSERT INTO users (id,email,email_verified_at,role) VALUES (${a},${owner.email},now(),'admin')`;
await runMigrations(sql,migrations,{through:18,owner,enforce:true,sessionRoles:await makeFixtureSessionRoles(sql)});
await sql`INSERT INTO users (id,email,email_verified_at) VALUES (${b},'scheduler-b@example.test',now())`;
const role = await createTenantAppRole(fixture,{
  jobs:["SELECT","INSERT","UPDATE"], pipeline_runs:["SELECT","INSERT","UPDATE"], pipeline_run_steps:["SELECT","INSERT","UPDATE"],
  daily_reports:["SELECT","INSERT","UPDATE"], raw_items:["SELECT","INSERT"], extractions:["SELECT","INSERT","UPDATE","DELETE"],
  notes:["SELECT"], note_loads:["INSERT"], contacts:["SELECT"], source_quality:["SELECT"], prompt_versions:["SELECT"],
  newsletter_sender_rules:["SELECT"], rss_feeds:["SELECT"], ingest_drops:["SELECT","INSERT","DELETE"],
  imap_mailbox_checkpoints:["SELECT","INSERT","UPDATE"],
});
await sql.unsafe(`GRANT SELECT (id,status,email_verified_at,deleted_at) ON public.users TO ${role.role}`);
await sql.unsafe(`GRANT SELECT (id,user_id,account_user,kind,ignore,custom_instructions,created_at) ON public.email_accounts TO ${role.role}`);
await sql.unsafe(`GRANT UPDATE (run_date,source_type,source_name,raw_content,received_at) ON public.raw_items TO ${role.role}`);

const date = "2031-02-03";
const inBerlin = (at: string, day = date) => `${day}T${at}:00Z`;
const onlyQueue = (day = date) => sql`
  SELECT user_id,status,failure,to_char(run_after AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS due,
    locked_at IS NOT NULL AS locked, finished_at IS NOT NULL AS finished
  FROM jobs WHERE run_date=${day} ORDER BY user_id`;
const fixtureEntry = new URL("./scheduler-process.ts",import.meta.url).pathname;

function start(
  action:"tick"|"dispatch"|"direct"|"reconcile", id:string, when:string, zone = "Europe/Berlin", mode = "success",
  flags:Record<string,string> = {},
) {
  return Bun.spawn([process.execPath,"--no-env-file",fixtureEntry,action,id,when,zone,mode],{
    env:{ PATH:process.env.PATH ?? "", DATABASE_URL:role.url,
      PIDRA_TENANT_SCHEDULER_FIXTURE:"1",PIDRA_TENANT_EXTRACTION_FIXTURE:"1",...flags },
    stdout:"pipe",stderr:"pipe",
  });
}

async function invoke(...args:Parameters<typeof start>) {
  const child = start(...args);
  const [out,err,exit] = await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
  return {out:out.trim().split("\n"),err:err.trim(),exit};
}
const reply = (state:string,modelCalls = 0) => ({
  exit:0,err:"",out:[...Array.from({length:modelCalls},()=> "mock synthesis entered"),state],
});

export { sql,role,a,b,date,inBerlin,onlyQueue,start,invoke,reply };
