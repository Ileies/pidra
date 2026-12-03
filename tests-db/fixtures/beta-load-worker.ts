// A single disposable worker for the 100-account integration rehearsal. No network providers are imported.
import { SQL } from "bun";
import { isDisposableTenantTarget } from "../../src/db/local-fixture-target";
import { requireTenantId, type TenantId } from "../../src/db/tenant-id";
import { isUuid } from "../../src/util/ids";
import type { FixturePrivateBriefingOptions } from "../../src/pipeline/local-tenant-extraction";

const cohort = 100, parallelism = 4, modelDelayMs = 15;
const date = "2031-02-03", instant = "2031-02-03T07:00:00.000Z", timeZone = "Europe/Berlin";
const clock = () => new Date(instant);
const mailTime = new Date("2031-02-03T06:55:00Z");
const flags = ["EXTRACTION","SCHEDULER","IMAP","CALENDAR"];
const modelPrompts = {extraction:"Local synthetic newsletter",personalClassification:"Local synthetic personal mail"};
const synthesisPrompts = {section1:"Local synthetic Section 1",section2:"Local synthetic Section 2"};
const newsletter = "Fixture Digest";
const calendarId = "shared load event";
const accountMarker = (index:number) => "[LOCAL-" + String(index+1).padStart(3,"0") + "]";
const roundMs = (ms:number) => Math.round(ms*100)/100;

type Account = { user:TenantId;personalMailbox:string;newsletterMailbox:string;marker:string };
type Counts = { modelCalls:number;transportCalls:number;peakConcurrentJobs:number;active:number };
type Timing = { queuedAt:number;startedAt:number;finishedAt:number };

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function loadAccounts(): Account[] {
  const raw = process.env.PIDRA_BETA_LOAD_ACCOUNTS;
  check(raw && raw.length < 30_000,"Expected only the disposable test cohort");
  const parsed: unknown = JSON.parse(raw);
  check(Array.isArray(parsed) && parsed.length === cohort,"Expected exactly 100 synthetic accounts");
  const ids = new Set<string>();
  const accounts = parsed.map((entry: unknown) => {
    check(entry && typeof entry === "object","Malformed synthetic account");
    const {user,personalMailbox,newsletterMailbox,marker} = entry as Record<string,unknown>;
    const uid = requireTenantId(user);
    check(typeof personalMailbox === "string" && isUuid(personalMailbox)
      && typeof newsletterMailbox === "string" && isUuid(newsletterMailbox)
      && typeof marker === "string" && /^\[LOCAL-\d{3}\]$/.test(marker),"Malformed synthetic account fields");
    for (const id of [uid,personalMailbox,newsletterMailbox]) {
      const normalized = id.toLowerCase();
      check(!ids.has(normalized),"Synthetic account or source ID reused");
      ids.add(normalized);
    }
    return {user:uid,personalMailbox,newsletterMailbox,marker};
  }).sort((a,b)=>a.marker.localeCompare(b.marker));
  check(accounts.every((account,index)=>account.marker===accountMarker(index)),"Expected the exact synthetic marker set");
  return accounts;
}

async function eachBounded<T>(items: readonly T[], work:(item:T,index:number)=>Promise<void>) {
  let next=0, halted=false;
  const lanes = Array.from({length:parallelism},async () => {
    while (!halted && next < items.length) {
      const index=next++;
      try { await work(items[index],index); }
      catch (cause) { halted=true; throw cause; }
    }
  });
  const outcomes = await Promise.allSettled(lanes);
  const failure = outcomes.find((result)=>result.status==="rejected");
  if (failure) throw failure.reason;
}

function gate(expected:number) {
  let arrivals=0;
  const ready=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  return {
    ready:ready.promise, release:()=>release.resolve(),
    async enter() {
      check(++arrivals<=expected,"A paused fixture phase was called too often");
      if (arrivals===expected) ready.resolve();
      await release.promise;
    },
  };
}

async function waitGate(gateReady:Promise<void>, drain:Promise<void>) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([gateReady,drain.then(()=>{ throw new Error("Workers finished before reaching a fixture gate"); }),
      new Promise<never>((_,reject)=>{timeout=setTimeout(()=>reject(new Error("Workers timed out before reaching a fixture gate")),10_000);})]);
  } finally { clearTimeout(timeout); }
}

async function observeNoTransactions(observer:SQL) {
  // The same-role observer can inspect every worker session. Its own SELECT has an xact_start.
  // Give the statistics view time to reflect a just-returned COMMIT while every mock remains paused.
  let active=-1;
  for (let attempt=0; attempt<20; attempt++) {
    const [row] = await observer`SELECT count(*)::int AS active FROM pg_stat_activity
      WHERE usename=current_user AND pid<>pg_backend_pid() AND xact_start IS NOT NULL`;
    active=row.active;
    if (active===0) break;
    await Bun.sleep(25);
  }
  check(active===0,"A worker held a database transaction across a suspended mock call");
  return active;
}

function onlyThisMarker(content:string, marker:string) {
  const found=content.match(/\[LOCAL-\d{3}\]/g);
  check(found?.length && found.every((value)=>value===marker),"Missing own marker or foreign account marker found");
}

function message(marker:string, fromDigest:boolean) {
  return Buffer.from([
    `Message-ID: <same-cohort-${fromDigest ? "digest" : "personal"}@mail.example.test>`,
    `Date: ${mailTime.toUTCString()}`,"To: Fixture Recipient <recipient@example.test>",
    fromDigest ? "From: Fixture Digest <fixture@digest.example.test>" : "From: Fictional Person <person@example.test>",
    `Subject: Synthetic ${fromDigest ? "newsletter" : "personal mail"}`,
    ...(fromDigest ? ["Precedence: bulk","List-ID: Fixture Digest <list.digest.example.test>"] : []),
    "MIME-Version: 1.0","Content-Type: text/plain; charset=utf-8","",
    `${fromDigest ? "Newsletter" : "Personal mail"} fixture body ${marker}`,"",
  ].join("\r\n"));
}

function mockSources(account:Account, counts:Counts, probes?:{transport:ReturnType<typeof gate>;synthesis:ReturnType<typeof gate>}): FixturePrivateBriefingOptions {
  const {marker}=account;
  const transport=async()=>{counts.transportCalls++;await probes?.transport.enter();};
  const read=(fromDigest:boolean)=>async(since:Date)=>{
    await transport();
    check(since<=mailTime,"Synthetic RFC822 delivery excluded by the IMAP date window");
    return [message(marker,fromDigest)];
  };
  return {
    neutralPrompts:modelPrompts,neutralSynthesisPrompts:synthesisPrompts,
    fixtureMail:{now:clock(),mailboxes:[
      {id:account.personalMailbox,readSince:read(false)},{id:account.newsletterMailbox,readSince:read(true)},
    ]},
    fixtureCalendar:{now:clock(),listEvents:async(query)=>{
      await transport();
      check(query.calendarId==="primary" && query.timeMin===instant && query.singleEvents,"Expected the synthetic primary Calendar query");
      return [{id:calendarId,summary:`Calendar ${marker}`,start:{dateTime:date+"T10:00:00Z"},end:{dateTime:date+"T10:30:00Z"}}];
    }},
    model:async <T>(system:string,content:string)=>{
      counts.modelCalls++;
      onlyThisMarker(content,marker);
      await Bun.sleep(modelDelayMs);
      if (system===modelPrompts.extraction) {
        check(content.includes("Newsletter fixture body"),"Newsletter extraction got the wrong source");
        return {source:newsletter,date,skip_reason:null,items:[{headline:`Newsletter ${marker}`,
          topic_tags:[],entities:[],key_claim:`Synthetic claim ${marker}`,relevance_score:4,substance:"fact"}]} as T;
      }
      check(system.includes(modelPrompts.personalClassification) && content.includes("Personal mail fixture body"),
        "Personal classification got the wrong source");
      return {type:"email",email_category:"personal_important",urgency:"high",action_required:`Personal ${marker}`,
        unknown_context:false,question_for_user:null} as T;
    },
    synthesize:async (system,content)=>{
      counts.modelCalls++;
      onlyThisMarker(content,marker);
      const payload=JSON.parse(content);
      check(payload.report_date===date,"Synthesis got another day's data");
      if (system===synthesisPrompts.section1) {
        const items=payload.todays_items;
        check(items?.length===1 && items[0].source===newsletter && items[0].headline===`Newsletter ${marker}`
          && typeof items[0].id==="string" && !Object.hasOwn(payload,"calendar_next_7_days"),"Unexpected isolated Section 1 payload");
        await probes?.synthesis.enter();
        await Bun.sleep(modelDelayMs);
        return {text:`## Intelligence Briefing\n\n### Technology\n\n- ${items[0].headline} <!--refs:${items[0].id}-->`,tokensIn:11,tokensOut:3};
      }
      const events=payload.calendar_next_7_days, items=payload.personal_items;
      check(system===synthesisPrompts.section2 && events?.length===1 && events[0].id===calendarId
        && events[0].title===`Calendar ${marker}` && items?.length===1 && items[0].action_required===`Personal ${marker}`
        && typeof items[0].id==="string", "Unexpected isolated Section 2 or Calendar payload");
      await Bun.sleep(modelDelayMs);
      return {text:`## Personal Action Center\n\n### High\n\n- ${items[0].action_required} <!--refs:${items[0].id}-->\n- ${events[0].title}`,
        tokensIn:11,tokensOut:3};
    },
  };
}

function percentile(values:number[], p:number) {
  return roundMs(values.sort((a,b)=>a-b)[Math.ceil(values.length*p)-1]);
}

async function execute() {
  const mode=Bun.argv[2];
  check(mode==="drain" || mode==="restart","Unknown local load mode");
  const url=process.env.DATABASE_URL;
  check(url && isDisposableTenantTarget(url),"Local load requires an explicit throwaway test role and database");
  check(flags.every((flag)=>process.env[`PIDRA_TENANT_${flag}_FIXTURE`]==="1"),"Missing synthetic fixture flag");
  check(!["OPENAI_API_KEY","BRAVE_SEARCH_API_KEY","GOOGLE_REFRESH_TOKEN","GOOGLE_CLIENT_SECRET"]
    .some((key)=>process.env[key]),"Provider keys are not allowed in the local load worker");
  const accounts=loadAccounts();
  let blockedHttp=0;
  globalThis.fetch = Object.assign(async()=>{blockedHttp++;throw new Error("HTTP is disabled for the local load fixture");},
    {preconnect:()=>{blockedHttp++;throw new Error("HTTP preconnect is disabled for the local load fixture");}});
  const {rehearseBriefingScheduleTick,rehearseBriefingDispatch}=await import("../../src/pipeline/local-tenant-scheduler");
  const {getTenantReport}=await import("../../src/pipeline/tenant-report-store");
  const {db}=await import("../../src/db");
  const observer=new SQL({url,max:1,connectionTimeout:5});
  const counts:Counts={modelCalls:0,transportCalls:0,peakConcurrentJobs:0,active:0};
  const timing:Timing[]=accounts.map(()=>({queuedAt:0,startedAt:0,finishedAt:0}));
  const transport=gate(parallelism*3), synthesis=gate(parallelism);
  let enqueued=0,alreadyEnqueued=0,completed=0,skipped=0,verifiedReports=0;
  let transportOpenTransactions=-1,synthesisOpenTransactions=-1;
  try {
    const tickStart=performance.now();
    await eachBounded(accounts,async (account,index)=>{
      const result=await rehearseBriefingScheduleTick({user:account.user,timeZone},clock);
      timing[index].queuedAt=performance.now();
      check(result===(mode==="drain" ? "queued" : "already_enqueued"),"Unexpected scheduled occurrence state");
      if (result==="queued") enqueued++; else alreadyEnqueued++;
    });
    const tickMs=roundMs(performance.now()-tickStart);
    const drainStart=performance.now();
    const draining=eachBounded(accounts,async (account,index)=>{
      counts.peakConcurrentJobs=Math.max(++counts.active,counts.peakConcurrentJobs);
      const pause=mode==="drain" && index<parallelism ? {transport,synthesis} : undefined;
      try {
        timing[index].startedAt=performance.now();
        const result=await rehearseBriefingDispatch({user:account.user,timeZone},clock,mockSources(account,counts,pause));
        timing[index].finishedAt=performance.now();
        check(result===(mode==="drain" ? "completed" : "no_queued_job"),"Unexpected scoped briefing dispatch state: " + result);
        if (result==="completed") completed++; else skipped++;
      } finally { counts.active--; }
    });
    try {
      if (mode==="drain") {
        await waitGate(transport.ready,draining);
        transportOpenTransactions=await observeNoTransactions(observer);
        transport.release();
        await waitGate(synthesis.ready,draining);
        synthesisOpenTransactions=await observeNoTransactions(observer);
      }
    } finally {
      transport.release();
      synthesis.release();
      // Keep all handles alive until successful or failed lanes have finished unwinding.
      await draining.catch(()=>undefined);
    }
    await draining;
    const drainMs=roundMs(performance.now()-drainStart);
    await eachBounded(accounts,async (account)=>{
      const report=await getTenantReport(account.user,date);
      check(report?.fullReport && report.userId===account.user && report.reportDate===date,"Missing owned published report");
      onlyThisMarker(report.fullReport,account.marker);
      for (const part of ["Newsletter","Personal","Calendar"]) {
        check(report.fullReport.includes(`${part} ${account.marker}`),"Published report lacks its synthetic source marker");
      }
      verifiedReports++;
    });
    check(blockedHttp===0,"The synthetic pipeline tried to start outbound HTTP");
    const {modelCalls,transportCalls,peakConcurrentJobs}=counts;
    const measurements={tickMs,drainMs,peakConcurrentJobs,modelCalls,transportCalls,verifiedReports,
      maxRssKiB:process.resourceUsage().maxRSS};
    if (mode==="restart") {
      check(alreadyEnqueued===cohort && skipped===cohort && modelCalls===0 && transportCalls===0,"Restart repeated provider work");
      return {mode,alreadyEnqueued,skipped,...measurements};
    }
    check(enqueued===cohort && completed===cohort && modelCalls===cohort*4 && transportCalls===cohort*3
      && peakConcurrentJobs===parallelism,"Incomplete synthetic drain");
    const wait=timing.map((t)=>t.startedAt-t.queuedAt), duration=timing.map((t)=>t.finishedAt-t.startedAt);
    return {mode,enqueued,completed,transportOpenTransactions,synthesisOpenTransactions,...measurements,
      queueToStartP50Ms:percentile(wait,0.5),queueToStartP95Ms:percentile(wait,0.95),
      workerP50Ms:percentile(duration,0.5),workerP95Ms:percentile(duration,0.95)};
  } finally {
    await observer.close();
    await db.$client.close();
  }
}

try { process.stdout.write(JSON.stringify(await execute())+"\n"); }
catch (cause) {
  console.error(cause instanceof Error ? cause.message : "Synthetic load rehearsal failed");
  process.exitCode=1;
}
