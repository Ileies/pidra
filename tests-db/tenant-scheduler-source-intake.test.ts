// Mail and calendar intake through the actual scheduled worker, with synthetic transports only.
import { expect, test } from "bun:test";
import { sql,a,b,inBerlin,invoke,reply } from "./fixtures/tenant-scheduler-db";

test("failure of every supplied mailbox is visible on the actual run and prevents model work", async () => {
  const day = "2031-03-10", when = inBerlin("06:45",day);
  const mailbox = crypto.randomUUID();
  await sql`INSERT INTO email_accounts (id,user_id,label,host,account_user,password)
    VALUES (${mailbox},${a},'Synthetic box','inaccessible.example.test','offline@example.test','not a secret')`;
  expect(await invoke("tick",a,when)).toEqual(reply("queued"));
  expect(await invoke("dispatch",a,when,undefined,"mail_outage",{
    PIDRA_TENANT_IMAP_FIXTURE:"1",PIDRA_IMAP_OUTAGE_TEST_MAILBOX:mailbox,
  })).toEqual(reply("failed"));
  expect(await sql`SELECT status,step_errors FROM pipeline_runs WHERE user_id=${a} AND run_date=${day}`)
    .toEqual([{status:"failed",step_errors:[{step:"phase1",attempt:1,ts:when.replace("Z",".000Z"),
      error:"imap:offline@example.test: IMAP fixture transport socket unavailable"}]}]);
  expect(await sql`SELECT id FROM daily_reports WHERE user_id=${a} AND report_date=${day}`).toEqual([]);
});

test("a scoped calendar outage leaves healthy mail in the scheduled path but never passes an old event as current", async () => {
  const day = "2031-03-11", when = inBerlin("06:45",day);
  const inbox = crypto.randomUUID();
  await sql`INSERT INTO email_accounts (id,user_id,label,host,account_user,password)
    VALUES (${inbox},${a},'Synthetic available box','unreachable.example.test','working@example.test','not a secret')`;
  // Even a same-day snapshot from an earlier attempt isn't fresh evidence when this fetch fails.
  await sql`INSERT INTO raw_items (user_id,run_date,source_type,message_id,raw_content)
    VALUES (${a},${day},'calendar','calendar:primary-recurring-instance','{"title":"Known previous synthetic A event"}')`;
  const flags = {PIDRA_TENANT_IMAP_FIXTURE:"1",PIDRA_TENANT_CALENDAR_FIXTURE:"1",PIDRA_IMAP_OUTAGE_TEST_MAILBOX:inbox};
  expect(await invoke("tick",a,when)).toEqual(reply("queued"));
  expect(await invoke("tick",b,when)).toEqual(reply("queued"));
  const [unavailable, ok] = await Promise.all([
    invoke("dispatch",a,when,undefined,"calendar_outage",flags),
    invoke("dispatch",b,when,undefined,"calendar_ok",flags),
  ]);
  expect(unavailable).toEqual(reply("completed",2));
  expect(ok).toEqual(reply("completed",2));
  const [own] = await sql`SELECT status,step_errors FROM pipeline_runs WHERE user_id=${a} AND run_date=${day}`;
  expect(own).toEqual({status:"completed",step_errors:[{step:"phase1",attempt:1,ts:new Date(when).toISOString(),
    error:"calendar: Calendar fixture socket unavailable"}]});
  expect(await sql`SELECT status,step_errors FROM pipeline_runs WHERE user_id=${b} AND run_date=${day}`)
    .toEqual([{status:"completed",step_errors:null}]);
  const [aReport] = await sql`SELECT full_report FROM daily_reports WHERE user_id=${a} AND report_date=${day}`;
  expect(aReport.full_report).toContain("fixture mail survived");
  const rows = await sql`SELECT user_id,raw_content FROM raw_items WHERE run_date=${day} AND message_id='calendar:primary-recurring-instance'`;
  expect(rows).toHaveLength(2);
  expect(JSON.parse(rows.find((row)=>row.user_id === a)!.raw_content).title).toBe("Known previous synthetic A event");
  expect(JSON.parse(rows.find((row)=>row.user_id === b)!.raw_content).title).toBe("Synthetic scheduled meeting from the primary fixture");
});

test("Dec 4 catch-up follows the failed mailbox's Dec 1 success, not healthy Dec 3 reports or other mailboxes", async () => {
  const first = "2031-12-01", failed = "2031-12-03", retry = "2031-12-04";
  const at = (day: string) => inBerlin("06:45",day);
  const primaryA = crypto.randomUUID(), otherA = crypto.randomUUID(), primaryB = crypto.randomUUID();
  for (const [owner,id,login] of [[a,primaryA,"staged-a@example.test"],[a,otherA,"sibling-a@example.test"],[b,primaryB,"staged-b@example.test"]]) {
    await sql`INSERT INTO email_accounts (id,user_id,label,host,account_user,password)
      VALUES (${id},${owner},'Synthetic December box','inactive.example.test',${login},'not a secret')`;
  }
  const flags = (mailbox:string, sibling = "") => ({PIDRA_TENANT_IMAP_FIXTURE:"1",
    PIDRA_IMAP_OUTAGE_TEST_MAILBOX:mailbox,PIDRA_IMAP_CATCHUP_OTHER_BOX:sibling});
  expect(await invoke("tick",a,at(first))).toEqual(reply("queued"));
  expect(await invoke("dispatch",a,at(first),undefined,"mail_catchup_seed",flags(primaryA))).toEqual(reply("completed",2));

  const checkpoints = () => sql`
    SELECT mailbox_id,to_char(last_succeeded_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS day
    FROM imap_mailbox_checkpoints WHERE mailbox_id IN (${primaryA},${otherA},${primaryB})`;
  expect(await checkpoints()).toEqual([{mailbox_id:primaryA,day:first}]);

  expect(await invoke("tick",a,at(failed))).toEqual(reply("queued"));
  expect(await invoke("tick",b,at(failed))).toEqual(reply("queued"));
  const [degraded, healthy] = await Promise.all([
    invoke("dispatch",a,at(failed),undefined,"mail_catchup_gap",flags(primaryA,otherA)),
    invoke("dispatch",b,at(failed),undefined,"mail_catchup_seed",flags(primaryB)),
  ]);
  expect(degraded).toEqual(reply("completed",2));
  expect(healthy).toEqual(reply("completed",2));
  const aFailure = [{step:"phase1",attempt:1,ts:new Date(at(failed)).toISOString(),
    error:"imap:staged-a@example.test: IMAP fixture transport socket unavailable"}];
  const runs = await sql`SELECT user_id,status,step_errors FROM pipeline_runs WHERE run_date=${failed}`;
  expect(runs).toHaveLength(2);
  expect(runs.find((run)=>run.user_id === a)).toEqual({user_id:a,status:"completed",step_errors:aFailure});
  expect(runs.find((run)=>run.user_id === b)).toEqual({user_id:b,status:"completed",step_errors:null});
  const latest = new Map((await checkpoints()).map((row)=>[row.mailbox_id,row.day]));
  expect(latest).toEqual(new Map([[primaryA,first],[otherA,failed],[primaryB,failed]]));

  // DB defaults use real wall-clock time; this scenario freezes it as well. The old lookup
  // would pick A's newest completed run from Dec 3 and omit the Dec 2 delivery.
  await sql`UPDATE pipeline_runs SET started_at=${at(failed)},completed_at=${at(failed)}
    WHERE run_date=${failed} AND user_id IN (${a},${b})`;
  expect(await invoke("tick",a,at(retry))).toEqual(reply("queued"));
  expect(await invoke("dispatch",a,at(retry),undefined,"mail_catchup_recover",flags(primaryA))).toEqual(reply("completed",2));
  expect(await sql`
    SELECT user_id,run_date::text AS day,received_at::date::text AS received
    FROM raw_items WHERE message_id='<delayed-delivery@example.test>'`)
    .toEqual([{user_id:a,day:retry,received:"2031-12-02"}]);
  const [report] = await sql`SELECT full_report FROM daily_reports WHERE user_id=${a} AND report_date=${retry}`;
  expect(report.full_report).toContain("December fixture mail recovered");
  expect(new Map((await checkpoints()).map((row)=>[row.mailbox_id,row.day])))
    .toEqual(new Map([[primaryA,retry],[otherA,failed],[primaryB,failed]]));
});
