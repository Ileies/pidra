// Real migrated private queue, scheduler ticks and briefing worker, no timer service or provider.
import { expect, test } from "bun:test";
import { SQL } from "bun";
import { requireTenantId } from "../src/db/tenant-id";
import { sql,role,a,b,date,inBerlin,onlyQueue,start,invoke,reply } from "./fixtures/tenant-scheduler-db";

test("explicit flags and captured disposable DSN gate before any queue action", async () => {
  const missingTick = await invoke("tick",a,inBerlin("08:00"),undefined,undefined,{PIDRA_TENANT_SCHEDULER_FIXTURE:""});
  const missingWorker = await invoke("dispatch",a,inBerlin("08:00"),undefined,undefined,{PIDRA_TENANT_EXTRACTION_FIXTURE:""});
  const rejectedDsn = await invoke("tick",a,inBerlin("08:00"),undefined,undefined,{DATABASE_URL:"postgres://fixture@127.0.0.1:1/fixture"});
  for (const denied of [missingTick,missingWorker,rejectedDsn]) {
    expect(denied).toEqual({exit:1,err:"Briefing scheduling requires explicit local fixture flags and the disposable database",out:[""]});
  }
  const invalidZone = await invoke("tick",a,inBerlin("08:00"),"invalid/test");
  expect(invalidZone).toMatchObject({exit:1,err:"A fixture account requires an explicit IANA time zone",out:[""]});
  expect(await onlyQueue()).toEqual([]);
});

test("time is per account, local report date can differ from UTC, and a later same-day tick catches up", async () => {
  // Both fixtures use the inherited 06:30 local slot: Berlin's UTC instant differs from Kiritimati.
  expect(await invoke("tick",a,inBerlin("05:29"))).toEqual(reply("not_due"));
  expect(await invoke("dispatch",a,inBerlin("05:29"))).toEqual(reply("not_due"));
  expect(await invoke("dispatch",a,inBerlin("05:30"))).toEqual(reply("no_queued_job"));
  expect(await invoke("tick",b,"2031-02-02T16:29:00Z","Pacific/Kiritimati")).toEqual(reply("not_due"));
  expect(await invoke("tick",b,"2031-02-02T16:30:00Z","Pacific/Kiritimati")).toEqual(reply("queued"));

  const attempts = await Promise.all(Array.from({length:8},()=>invoke("tick",a,inBerlin("14:05"))));
  expect(attempts.filter((result)=>result.out[0] === "queued")).toEqual([reply("queued")]);
  expect(attempts.filter((result)=>result.out[0] !== "queued")).toEqual(Array(7).fill(reply("already_enqueued")));
  const rows = await onlyQueue();
  expect(rows).toHaveLength(2);
  expect(rows.find((row)=>row.user_id === a)).toMatchObject({status:"queued",locked:false,finished:false,due:inBerlin("05:30")});
  expect(rows.find((row)=>row.user_id === b)).toMatchObject({status:"queued",locked:false,finished:false,due:"2031-02-02T16:30:00Z"});
  expect(await sql`SELECT run_date FROM pipeline_runs WHERE run_date=${date}`).toEqual([]);

  // A held queue lock is skipped rather than held while running the worker. Each contender has
  // its own process/connection, including the eventual winners.
  await sql.begin(async (tx) => {
    await tx`SELECT id FROM jobs WHERE user_id=${a} AND run_date=${date} FOR UPDATE`;
    expect(await invoke("dispatch",a,inBerlin("14:05"))).toEqual(reply("no_queued_job"));
  });
  const executions = await Promise.all([
    ...Array.from({length:6},()=>invoke("dispatch",a,inBerlin("14:05"))),
    invoke("dispatch",b,"2031-02-02T16:31:00Z","Pacific/Kiritimati"),
  ]);
  expect(executions.filter((result)=>result.out.at(-1) === "completed")).toEqual(Array(2).fill(reply("completed",2)));
  expect(executions.filter((result)=>result.out.at(-1) !== "completed")).toEqual(Array(5).fill(reply("no_queued_job")));

  // A fresh worker and scheduler process see the persisted terminal slot, not an in-memory lock.
  expect(await invoke("tick",a,inBerlin("17:12"))).toEqual(reply("already_enqueued"));
  expect(await invoke("dispatch",a,inBerlin("17:12"))).toEqual(reply("no_queued_job"));
  expect((await onlyQueue()).every((r)=>r.status === "completed" && r.finished)).toBe(true);
  const reports = await sql`SELECT r.user_id,r.status,d.full_report FROM pipeline_runs r
    JOIN daily_reports d ON r.user_id=d.user_id AND r.run_date=d.report_date WHERE r.run_date=${date}`;
  expect(reports).toHaveLength(2);
  expect(reports.map((r)=>r.user_id).sort()).toEqual([a,b].sort());
  expect(reports.every((r)=>r.status === "completed" && r.full_report.includes(date))).toBe(true);
}, 20_000);

test("Berlin DST keeps 06:30; an early next-day tick does not invent a missed occurrence", async () => {
  // Sunday 2031-03-30 is already CEST by 06:30; Sunday 2031-10-26 is already CET.
  expect(await invoke("tick",a,"2031-03-30T04:29:00Z")).toEqual(reply("not_due"));
  expect(await invoke("tick",a,"2031-03-30T04:30:00Z")).toEqual(reply("queued"));
  expect(await invoke("tick",a,"2031-10-26T05:29:00Z")).toEqual(reply("not_due"));
  expect(await invoke("tick",a,"2031-10-26T05:30:00Z")).toEqual(reply("queued"));
  expect(await invoke("tick",a,"2031-10-27T02:00:00Z")).toEqual(reply("not_due"));
  expect(await invoke("dispatch",a,"2031-10-27T02:00:00Z")).toEqual(reply("not_due"));
  expect(await onlyQueue("2031-10-27")).toEqual([]);
});

test("account scope: no queue rows outside verified owner; inactive readers never dispatch", async () => {
  const day = "2031-03-02";
  const when = inBerlin("06:50",day);
  expect(await invoke("tick",a,when)).toEqual(reply("queued"));
  await sql`UPDATE users SET status='suspended' WHERE id=${a}`;
  try {
    expect(await invoke("tick",a,when)).toEqual(reply("ineligible"));
    expect(await invoke("dispatch",a,when)).toEqual(reply("ineligible"));
    expect(await invoke("tick",requireTenantId(crypto.randomUUID()),when)).toEqual(reply("ineligible"));
    const restricted = new SQL(role.url,{max:1});
    try {
      expect(await restricted`SELECT id FROM jobs`).toEqual([]);
      await restricted.begin(async (tx) => {
        await tx`SELECT set_config('app.user_id',${b},true)`;
        expect(await tx`SELECT user_id FROM jobs WHERE run_date=${day}`).toEqual([]);
        expect(await tx`UPDATE jobs SET status='running',locked_at=run_after
          WHERE user_id=${a} AND run_date=${day} RETURNING id`).toEqual([]);
      });
      await expect(restricted.begin(async (tx) => {
        await tx`SELECT set_config('app.user_id',${b},true)`;
        return tx`INSERT INTO jobs (user_id,run_date,run_after) VALUES (${a},'2031-03-03','2031-03-03T08:00:00Z')`;
      })).rejects.toMatchObject({errno:"42501"});
    } finally { await restricted.close(); }
    expect(await onlyQueue(day)).toEqual([{user_id:a,status:"queued",locked:false,finished:false,failure:null,due:inBerlin("05:30",day)}]);
  } finally {
    await sql`UPDATE users SET status='active' WHERE id=${a}`;
  }
});

test("failure and occupied-worker status are distinct from publication and never auto-retried", async () => {
  const day = "2031-03-04", when = inBerlin("06:32",day);
  expect(await invoke("tick",a,when)).toEqual(reply("queued"));
  expect(await invoke("tick",b,when)).toEqual(reply("queued"));
  const [failed,finished] = await Promise.all([
    invoke("dispatch",a,when,undefined,"fail"),invoke("dispatch",b,when),
  ]);
  expect(failed).toEqual(reply("failed",1));
  expect(finished).toEqual(reply("completed",2));
  const rows = await onlyQueue(day);
  expect(rows.find((row)=>row.user_id === a)).toMatchObject({status:"failed",failure:"briefing_failed",finished:true});
  expect(rows.find((row)=>row.user_id === b)).toMatchObject({status:"completed",failure:null,finished:true});
  expect(await sql`SELECT status,failed_step,step_errors FROM pipeline_runs WHERE user_id=${a} AND run_date=${day}`)
    .toEqual([{status:"failed",failed_step:"briefing",step_errors:null}]);
  expect(await sql`SELECT id FROM daily_reports WHERE user_id=${a} AND report_date=${day}`).toEqual([]);
  expect(await invoke("dispatch",a,when)).toEqual(reply("no_queued_job"));

  const occupied = "2031-03-05", occupiedWhen = inBerlin("06:32",occupied);
  await sql`INSERT INTO pipeline_runs (user_id,run_date,status) VALUES (${a},${occupied},'running')`;
  expect(await invoke("tick",a,occupiedWhen)).toEqual(reply("queued"));
  expect(await invoke("dispatch",a,occupiedWhen)).toEqual(reply("blocked"));
  expect(await onlyQueue(occupied)).toEqual([{user_id:a,status:"blocked",locked:true,finished:true,failure:"already_running",due:inBerlin("05:30",occupied)}]);
  expect(await sql`SELECT id FROM daily_reports WHERE user_id=${a} AND report_date=${occupied}`).toEqual([]);
});

test("killing one worker in model code leaves a durable uncertain claim and no transaction", async () => {
  const day = "2031-03-06", when = inBerlin("06:32",day);
  expect(await invoke("tick",a,when)).toEqual(reply("queued"));
  const running = start("dispatch",a,when,undefined,"hang");
  const reader = running.stdout.getReader();
  try {
    const part = await reader.read();
    expect(new TextDecoder().decode(part.value)).toContain("mock synthesis entered");
    expect(await sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename=${role.role} AND xact_start IS NOT NULL`)
      .toEqual([{n:0}]);
    expect(await onlyQueue(day)).toEqual([{user_id:a,status:"running",locked:true,finished:false,failure:null,due:inBerlin("05:30",day)}]);
    expect(await sql`SELECT status FROM pipeline_runs WHERE user_id=${a} AND run_date=${day}`).toEqual([{status:"running"}]);
    expect(await sql`SELECT id FROM daily_reports WHERE user_id=${a} AND report_date=${day}`).toEqual([]);
  } finally {
    running.kill("SIGKILL");
    await running.exited;
    reader.releaseLock();
  }
  expect(await invoke("tick",a,inBerlin("10:32",day))).toEqual(reply("already_enqueued"));
  expect(await invoke("dispatch",a,inBerlin("10:32",day))).toEqual(reply("no_queued_job"));
  expect(await onlyQueue(day)).toEqual([{user_id:a,status:"running",locked:true,finished:false,failure:null,due:inBerlin("05:30",day)}]);
  const [held] = await sql`SELECT id,run_id FROM jobs WHERE user_id=${a} AND run_date=${day}`;
  expect(held.run_id).not.toBeNull();
  expect(await invoke("reconcile",a,when,held.id,day)).toEqual(reply("unchanged"));
  expect(await invoke("tick",a,inBerlin("06:32","2031-03-07"))).toEqual(reply("queued"));
  expect(await invoke("dispatch",a,inBerlin("06:32","2031-03-07"))).toEqual(reply("completed",2));
},15_000);

test("only an exact current COMMIT-before-crash report can settle its held job, with no new model work", async () => {
  const day = "2031-03-08", when = inBerlin("06:45",day);
  for (const account of [a,b]) {
    expect(await invoke("tick",account,when)).toEqual(reply("queued"));
    const killed = start("dispatch",account,when,undefined,"crash_after_publish");
    const [out,err] = await Promise.all([new Response(killed.stdout).text(),new Response(killed.stderr).text(),killed.exited]);
    expect(killed.signalCode).toBe("SIGKILL");
    expect(out.trim().split("\n")).toEqual(["mock synthesis entered","mock synthesis entered"]);
    expect(err).toBe("");
  }
  const before = await sql`
    SELECT j.user_id,j.id,j.run_id,j.status,d.id AS report_id,d.scheduled_run_id,r.status AS run_state,d.full_report
    FROM jobs j JOIN pipeline_runs r ON r.user_id=j.user_id AND r.run_date=j.run_date AND r.id=j.run_id
    JOIN daily_reports d ON d.user_id=j.user_id AND d.report_date=j.run_date WHERE j.run_date=${day}
    ORDER BY j.user_id`;
  expect(before).toHaveLength(2);
  expect(before.every((entry)=>entry.status === "running" && entry.run_state === "completed"
    && entry.run_id === entry.scheduled_run_id && entry.full_report.includes(day))).toBe(true);
  const own = before.find((entry)=>entry.user_id === a)!;
  const other = before.find((entry)=>entry.user_id === b)!;
  // Own scope, calendar day and exact job UUID all have to agree. Account B's completed
  // same-day report cannot be used as evidence while supplying A's job ID.
  expect(await invoke("reconcile",b,when,own.id,day)).toEqual(reply("unchanged"));
  expect(await invoke("reconcile",a,when,own.id,"2031-03-09")).toEqual(reply("unchanged"));
  expect(await invoke("reconcile",a,when,requireTenantId(crypto.randomUUID()),day)).toEqual(reply("unchanged"));
  expect((await onlyQueue(day)).map((row)=>row.status)).toEqual(["running","running"]);

  const results = await Promise.all(Array.from({length:5},()=>invoke("reconcile",a,when,own.id,day)));
  expect(results.filter((r)=>r.out[0] === "settled")).toEqual([reply("settled")]);
  expect(results.filter((r)=>r.out[0] !== "settled")).toEqual(Array(4).fill(reply("unchanged")));
  const [still] = await sql`
    SELECT j.status, d.id AS report_id, d.full_report
    FROM jobs AS j JOIN daily_reports AS d ON d.user_id=j.user_id AND d.report_date=j.run_date WHERE j.id=${own.id}`;
  expect(still).toEqual({status:"completed",report_id:own.report_id,full_report:own.full_report});
  expect(await invoke("tick",a,when)).toEqual(reply("already_enqueued"));
  expect(await invoke("dispatch",a,when)).toEqual(reply("no_queued_job"));
  expect(await sql`SELECT count(*)::int AS n FROM pipeline_runs WHERE user_id=${a} AND run_date=${day}`).toEqual([{n:1}]);

  // An independent existing run (not an automated retry) writes a byte-identical report on
  // the same account/date. The trigger must clear the marker even though the content matches.
  expect(await invoke("direct",b,when,undefined,day)).toEqual(reply("completed",2));
  const [replacement] = await sql`
    SELECT id,full_report,scheduled_run_id FROM daily_reports WHERE user_id=${b} AND report_date=${day}`;
  expect(replacement).toEqual({id:other.report_id,full_report:other.full_report,scheduled_run_id:null});
  expect(await invoke("reconcile",b,when,other.id,day)).toEqual(reply("unchanged"));
  const [differentRun] = await sql`
    SELECT id FROM pipeline_runs WHERE user_id=${b} AND run_date=${day} AND id<>${other.run_id} AND status='completed'`;
  // Even a present marker for a different, real completed run is not evidence for the held job.
  await sql`UPDATE daily_reports SET scheduled_run_id=${differentRun.id} WHERE user_id=${b} AND report_date=${day}`;
  expect(await invoke("reconcile",b,when,other.id,day)).toEqual(reply("unchanged"));
  expect((await onlyQueue(day)).find((row)=>row.user_id === b)).toMatchObject({status:"running",finished:false});
  expect(await invoke("dispatch",b,when)).toEqual(reply("no_queued_job"));

  // The FK itself rejects labeling A's job or report with the unlinked run from B.
  await expect(sql`UPDATE jobs SET run_id=${differentRun.id} WHERE id=${own.id}`).rejects.toMatchObject({errno:"23503"});
  await expect(sql`UPDATE daily_reports SET scheduled_run_id=${differentRun.id} WHERE id=${own.report_id}`)
    .rejects.toMatchObject({errno:"23503"});
},20_000);
