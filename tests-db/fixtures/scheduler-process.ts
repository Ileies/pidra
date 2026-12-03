// Spawned only by the scheduler integration test, with --no-env-file and no provider config.
import { requireTenantId } from "../../src/db/tenant-id";
import { rehearsePrivateBriefing, type FixturePrivateBriefingOptions } from "../../src/pipeline/local-tenant-extraction";
import {
  rehearseBriefingDispatch, rehearseBriefingScheduleTick, rehearseReconcileBriefingJob,
} from "../../src/pipeline/local-tenant-scheduler";

const [action,id,instant,zone,mode = "success"] = Bun.argv.slice(2);
const schedule = {user:requireTenantId(id),timeZone:zone!};
let reads = 0;
const clock = () => {
  // The second read is after the actual report/marker transaction has returned, but before
  // the job receipt transaction. Kill only this disposable process to exercise that gap.
  if (++reads === 2 && action === "dispatch" && mode === "crash_after_publish") process.kill(process.pid,"SIGKILL");
  return new Date(instant!);
};
const testClock = new Date(instant!);
const calendarTitle = "Synthetic scheduled meeting from the primary fixture";
const delayedReceivedAt = new Date("2031-12-02T13:00:00Z");
const mailBox = process.env.PIDRA_IMAP_OUTAGE_TEST_MAILBOX!;
const catchupBox = process.env.PIDRA_IMAP_CATCHUP_OTHER_BOX!;
const isCatchup = ["mail_catchup_seed","mail_catchup_gap","mail_catchup_recover"].includes(mode);
const recoveryMail = Buffer.from([
  "Message-ID: <delayed-delivery@example.test>", "From: Fixture Sender <sender@example.test>",
  "To: Fixture Reader <reader@example.test>", "Subject: Catch-up mail", "Content-Type: text/plain",
  "Date: " + delayedReceivedAt.toUTCString(), "", "recovered synthetic delayed mail",
].join("\r\n"));
const models: FixturePrivateBriefingOptions = {
  neutralPrompts:{extraction:"synthetic extraction prompt",personalClassification:"synthetic classification prompt"},
  neutralSynthesisPrompts:{section1:"synthetic intelligence prompt",section2:"synthetic personal prompt"},
  fixtureMail:isCatchup ? {
    now:testClock,
    mailboxes:[{id:mailBox,readSince:async (since) => {
      if (mode === "mail_catchup_gap") throw new Error("Synthetic failed mail refresh");
      if (mode !== "mail_catchup_recover") return [];
      // A provider can only deliver an item inside the requested window.
      return since <= delayedReceivedAt ? [recoveryMail] : [];
    }},...(mode === "mail_catchup_gap" ? [{id:catchupBox,readSince:async () => []}] : [])],
  } : mode === "mail_outage" || mode === "calendar_outage" ? {
    now:testClock,
    mailboxes:[{id:mailBox,readSince:async () => {
      if (mode === "mail_outage") throw new Error("fictional mailbox transport detail must not escape");
      return [Buffer.from([
        "Message-ID: <calendar-degraded-mail@example.test>", "From: Fixture Sender <sender@example.test>",
        "To: Fixture Reader <reader@example.test>", "Subject: Workflow survives", "Content-Type: text/plain",
        "", "healthy private fixture mail",
      ].join("\r\n"))];
    }}],
  } : undefined,
  fixtureCalendar:mode === "calendar_outage" || mode === "calendar_ok" ? {
    now:testClock,
    listEvents:async () => {
      if (mode === "calendar_outage") throw new Error("fictional calendar transport record and confidential event marker");
      return [{id:"primary-recurring-instance",summary:calendarTitle,start:{date:"2031-03-11"},end:{date:"2031-03-12"}}];
    },
  } : undefined,
  model:async <T>(_system:string, content:string) => {
    if (mode === "calendar_outage" && content.includes("healthy private fixture mail")) {
      return {type:"email",email_category:"personal_important",urgency:"high",action_required:"fixture mail survived",
        unknown_context:false,question_for_user:null} as T;
    }
    if (mode === "mail_catchup_recover" && content.includes("recovered synthetic delayed mail")) {
      return {type:"email",email_category:"personal_important",urgency:"high",action_required:"December fixture mail recovered",
        unknown_context:false,question_for_user:null} as T;
    }
    throw new Error("Unexpected raw source in the test scenario");
  },
  synthesize:async (system,input) => {
    const payload = JSON.parse(input);
    const {report_date,calendar_next_7_days,personal_items} = payload;
    if (mode === "empty_sources") {
      const fields = system === "synthetic personal prompt"
        ? ["personal_items","calendar_next_7_days","active_todos","known_contacts","notes_personal"]
        : ["todays_items","active_topics","revivable_topics","notes_intel"];
      if (fields.some((name)=>!Array.isArray(payload[name]) || payload[name].length !== 0)
        || payload.long_term_context !== null || payload.context_corrections !== null
        || (system === "synthetic personal prompt" ? payload.web_search_mentions !== null
          : payload.news_headlines !== null || payload.web_search?.slot1_topic_deepdive !== null)) {
        throw new Error("An invited fixture without sources must not offer any private or shared content");
      }
      console.log("empty synthesis entered");
      return {text:"",tokensIn:0,tokensOut:0};
    }
    console.log("mock synthesis entered");
    if (system === "synthetic personal prompt" && (mode === "calendar_outage" || mode === "calendar_ok")) {
      if (!Array.isArray(calendar_next_7_days)) throw new Error("Expected the real Section 2 calendar field");
      if (mode === "calendar_outage") {
        if (calendar_next_7_days.length !== 0) throw new Error("No stale calendar payload on failure");
        if (personal_items.length !== 1 || personal_items[0].action_required !== "fixture mail survived") {
          throw new Error("Expected mail from the healthy source during a partial outage");
        }
        return {text:"## Personal Action Center\n\n### High\n\n- fixture mail survived",tokensIn:12,tokensOut:3};
      }
      if (calendar_next_7_days.length !== 1 || calendar_next_7_days[0].title !== calendarTitle) {
        throw new Error("The calendar must reach the actual Section 2 payload");
      }
    }
    if (system === "synthetic personal prompt" && mode === "mail_catchup_recover") {
      if (personal_items.length !== 1 || personal_items[0].action_required !== "December fixture mail recovered") {
        throw new Error("The Dec 2 delivery must enter the Dec 4 briefing");
      }
      return {text:"## Personal Action Center\n\n### High\n\n- December fixture mail recovered",tokensIn:12,tokensOut:3};
    }
    if (mode === "hang") await Bun.sleep(25_000);
    if (mode === "fail") throw new Error("synthetic confidential model exception must not be persisted");
    return {text:"- Synthetic scheduled report for " + report_date,tokensIn:12,tokensOut:3};
  },
};
try {
  if (action === "tick") {
    console.log(await rehearseBriefingScheduleTick(schedule,clock));
  } else if (action === "dispatch") {
    console.log(await rehearseBriefingDispatch(schedule,clock,models));
  } else if (action === "direct") {
    console.log(await rehearsePrivateBriefing(schedule.user,mode,models));
  } else if (action === "reconcile") {
    const recovered = await rehearseReconcileBriefingJob(schedule.user,mode,zone!,clock);
    console.log(recovered ? "settled" : "unchanged");
  } else throw new Error("Invalid fixture operation");
} catch (e) {
  console.error(e instanceof Error ? e.message : "Synthetic subprocess failed");
  process.exitCode = 1;
}
