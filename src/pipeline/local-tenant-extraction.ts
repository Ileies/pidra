// Explicit opt-in to the existing extraction stage against a throwaway, account-scoped database.
// No scheduled/production caller imports this module and no default provider is available.
import { usesDisposableTenantDatabase } from "../db";
import type { TenantId } from "../db/tenant-id";
import type { CallOptions } from "../ai/openai";
import { ingestTenantFixtureMail, type FixtureMailOptions } from "../ingest/local-tenant-imap";
import {
  ingestTenantFixtureCalendar, loadTenantFixtureCalendarRows, type FixtureCalendarOptions,
} from "../ingest/local-tenant-calendar";
import { resolveTenantPrompt } from "../ai/tenant-prompt-store";
import { SECTION1_CAPACITY } from "./section1-handoff";
import { BRIEFING_SECTION_OPTS, buildSection1Payload, buildSection2Payload } from "./section-payloads";
import { assembleBriefingMarkdown, briefingSummary } from "./report-markdown";
import { loadTenantPrivateContext } from "./tenant-private-context";
import { filterPrivateBriefingRefs } from "./tenant-briefing-refs";
import { setDetail, span } from "../util/trace";
import { runTenantBriefing } from "./tenant-runner";
import { recordTenantIngestWarnings } from "./tenant-run-store";
import { runExtractionCore, type ExtractionInputs, type ExtractionModel } from "./phase2-core";
import { loadTenantExtractionInputs, tenantExtractionPersistence } from "./tenant-extraction-store";

type FixtureInputs = Readonly<{
  neutralPrompts: ExtractionInputs["prompts"];
  model: ExtractionModel;
}>;

export type FixtureExtractionOptions = FixtureInputs & Readonly<{
  fixtureDraft: Parameters<typeof runTenantBriefing>[2];
}>;

export type FixturePrivateBriefingOptions = FixtureInputs & Readonly<{
  neutralSynthesisPrompts: { section1: string; section2: string };
  fixtureMail?: FixtureMailOptions;
  fixtureCalendar?: FixtureCalendarOptions;
  synthesize: (system: string, input: string, options: CallOptions) =>
    Promise<{ text: string; tokensIn: number; tokensOut: number }>;
}>;

function assertFixture() {
  if (process.env.PIDRA_TENANT_EXTRACTION_FIXTURE !== "1" || !usesDisposableTenantDatabase()) {
    throw new Error("Private extraction rehearsal requires the disposable local test database and explicit fixture flag");
  }
}

function extractPrivateRun(account: TenantId, day: string, options: FixtureInputs) {
  return span("phase2", async () => {
    const input = await loadTenantExtractionInputs(account, day, options.neutralPrompts);
    setDetail(await runExtractionCore(day, input, tenantExtractionPersistence(account, day), options.model));
  });
}

/** The original extraction-only rehearsal, without declaring later stages connected. */
export async function rehearsePrivateExtraction(user: TenantId, date: string, options: FixtureExtractionOptions) {
  assertFixture();
  return runTenantBriefing(user,date,async (account,day,usage,runId) => {
    await extractPrivateRun(account,day,options);
    return options.fixtureDraft(account,day,usage,runId);
  });
}

/**
 * The actual staged chain: optional synthetic mail/primary-calendar intake, private extraction/gate,
 * two-section publication, and existing run status. Only synthetic source reads and model
 * calls are injected; there is no supplied-draft callback or live connector/news/skills fallthrough.
 */
export async function rehearsePrivateBriefing(user: TenantId, date: string, options: FixturePrivateBriefingOptions, scheduledJobId?: string) {
  assertFixture();
  if (scheduledJobId !== undefined && process.env.PIDRA_TENANT_SCHEDULER_FIXTURE !== "1") {
    throw new Error("Scheduled private briefing requires the local scheduler fixture flag");
  }
  if (!options.neutralSynthesisPrompts.section1.trim() || !options.neutralSynthesisPrompts.section2.trim()) {
    throw new Error("Both synthetic synthesis defaults must be explicitly supplied");
  }
  return runTenantBriefing(user,date,async (account,day,_usage,runId) => {
    const mail = options.fixtureMail, calendar = options.fixtureCalendar;
    const calendarIds = mail || calendar ? await span("phase1",async () => {
      const [mailResult, calendarResult] = await Promise.all([
        mail ? ingestTenantFixtureMail(account,day,mail) : null,
        calendar ? ingestTenantFixtureCalendar(account,day,calendar) : null,
      ]);
      const warnings = [...(mailResult?.failures ?? []),...(calendarResult?.failures ?? [])];
      const successes = (mailResult?.successful ?? 0) + (calendarResult?.successful ?? 0);
      await recordTenantIngestWarnings(account,day,runId,warnings);
      setDetail({
        emailCount:mailResult?.stored ?? 0,ingestDrops:mailResult?.dropped ?? 0,
        calendarCount:calendarResult?.stored ?? 0,failedSources:warnings.length,
      });
      if (!successes && warnings.length) throw new Error("All fixture sources failed");
      return calendarResult?.rowIds ?? [];
    }) : [];
    await extractPrivateRun(account,day,options);
    const context = await span("phase3",async () => {
      const [own, calendarItems] = await Promise.all([
        loadTenantPrivateContext(account,day),
        calendarIds.length ? loadTenantFixtureCalendarRows(account,day,calendarIds) : [],
      ]);
      return {...own,calendarItems};
    });
    const selected = context.newsletterItems.slice(0,SECTION1_CAPACITY);
    const [intelPrompt, personalPrompt] = await Promise.all([
      resolveTenantPrompt(account,"section1",options.neutralSynthesisPrompts.section1),
      resolveTenantPrompt(account,"section2",options.neutralSynthesisPrompts.section2),
    ]);

    const sentNewsletterIds = selected.map((item)=>item.extraction.id);
    const offeredPersonalIds = context.personalItems.map((item)=>item.extraction.id);
    const intel = await span("phase5-section1",()=>options.synthesize(
      intelPrompt.text,buildSection1Payload(context,day,selected,[],null),{...BRIEFING_SECTION_OPTS},
    ));
    const personal = await span("phase5-section2",()=>options.synthesize(
      personalPrompt.text,buildSection2Payload(context,day),{...BRIEFING_SECTION_OPTS},
    ));
    const section1 = filterPrivateBriefingRefs(intel.text,sentNewsletterIds);
    const section2 = filterPrivateBriefingRefs(personal.text,offeredPersonalIds);
    const citedIds = [...new Set([...section1.includedIds,...section2.includedIds])];
    return {
      markdown:assembleBriefingMarkdown(day,{section1:section1.text,section2:section2.text,news:""}),
      summary:briefingSummary(section1.text),
      itemCount:context.newsletterItems.length + context.personalItems.length,
      included:citedIds.length,
      tokensIn:intel.tokensIn + personal.tokensIn,
      tokensOut:intel.tokensOut + personal.tokensOut,
      aiCalls:2,
      webSearches:0,
      questionGateFired:false,
      privateSelection:{consideredIds:context.consideredIds,citedIds,sentNewsletterIds},
    };
  }, scheduledJobId);
}
