// Opt-in spoken briefings for an authenticated reader. All cache rows, costs and retention stay in
// that reader's PostgreSQL scope. No tenant-aware request may fall back to the legacy global store.
import { and, desc, eq, lt, ne, sql } from "drizzle-orm";
import { audioGenerationJobs, dailyReports, pipelineRuns, reportAudio } from "../db/schema";
import { requireTenantId, type TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { buildChapters, type Chapter } from "./chapters";
import { speechCostUsd } from "./cost";
import { AudioError } from "./errors";
import { manifestFor, renderSpeech, type SpokenAudio } from "./render";
import { claimTenantSpeech, failTenantSpeech, withSpeechAttempt, type AroundSpeechAttempt } from "./tenant-generation";


const KEEP_DAYS = 30;
type SpeechProvider = { model:string; voice:string } & (
  { speak: (chunk:string) => Promise<Buffer> } // Injected provider mock: no hidden retries.
  | { speakTracked: (chunk:string, aroundAttempt:AroundSpeechAttempt) => Promise<Buffer> }
);

const reportOf = (user: TenantId, date: string) =>
  and(eq(dailyReports.userId, user), eq(dailyReports.reportDate, date));
const audioOf = (user: TenantId, date: string, variant: string, key?: string) =>
  and(eq(reportAudio.userId, user), eq(reportAudio.reportDate, date), eq(reportAudio.variant, variant),
    key === undefined ? undefined : eq(reportAudio.chapterKey, key));

function missingChapter(): AudioError {
  return new AudioError("The report changed since the player loaded. Reload the page.", 409);
}

/** The injected speaker is server configuration, never request input. Test callers substitute fake audio. */
export function createTenantAudioStore(provider: SpeechProvider) {
  const { model, voice } = provider;
  const variant = `${model}:${voice}`;
  // Only unfinished work; resolved speech is stored in PostgreSQL, never here or on disk.
  const inFlight = new Map<string, Promise<SpokenAudio>>();

  async function audioManifest(account: TenantId, date: string) {
    const user = requireTenantId(account);
    const { json, cache } = await withPipelineUser(user, async (tx) => {
      const [report] = await tx.select({ json: dailyReports.reportJson }).from(dailyReports).where(reportOf(user, date)).limit(1);
      if (!report) throw new AudioError("There is no report for this day.", 404);
      const cache = await tx.select({ key: reportAudio.chapterKey, durationMs: reportAudio.durationMs })
        .from(reportAudio).where(audioOf(user, date, variant));
      return { json: report.json, cache };
    });
    return manifestFor(voice, json ? buildChapters(json) : [], new Map(cache.map((row) => [row.key, row.durationMs])));
  }

  async function generate(user: TenantId, date: string, chapter: Chapter): Promise<SpokenAudio> {
    const claim = await claimTenantSpeech({ user, date, key:chapter.key, variant });
    if (claim.kind === "cached") return claim.value;
    if (claim.kind === "stale") throw missingChapter();
    if (claim.kind === "held") throw new AudioError("This chapter already has a generation request. Try playback again later.", 409);
    const job = claim.job;
    try {
      const rendered = await renderSpeech(chapter.text, (chunk) => {
        const aroundAttempt: AroundSpeechAttempt = (send) => withSpeechAttempt(user, job, chunk.length, send);
        return "speakTracked" in provider
          ? provider.speakTracked(chunk, aroundAttempt)
          : aroundAttempt(() => provider.speak(chunk));
      });
      const published = await withPipelineUser(user, async (tx) => {
        const finish = (status: "published" | "stale" | "cache_hit", durationMs?: number) =>
          tx.update(audioGenerationJobs)
            .set({ status, finishedAt:sql`now()`, publishedDurationMs:durationMs ?? null })
            .where(and(eq(audioGenerationJobs.userId,user),eq(audioGenerationJobs.id,job),
              eq(audioGenerationJobs.status,"running")));
        // Keep provider attempts even when this chapter meets the old post-TTS stale check.
        const [report] = await tx.select({ json: dailyReports.reportJson }).from(dailyReports)
          .where(reportOf(user, date)).limit(1);
        if (!report?.json || !buildChapters(report.json).some((c) => c.key === chapter.key)) {
          await finish("stale");
          return null;
        }
        const [inserted] = await tx.insert(reportAudio)
          .values({ userId:user, reportDate:date, chapterKey:chapter.key, variant, ...rendered, chars:chapter.text.length })
          .onConflictDoNothing().returning({ key:reportAudio.chapterKey });
        if (!inserted) {
          const [hit] = await tx.select({ audio:reportAudio.audio, durationMs:reportAudio.durationMs })
            .from(reportAudio).where(audioOf(user,date,variant,chapter.key)).limit(1);
          if (!hit) throw new Error("The generated chapter was not saved");
          await finish("cache_hit");
          return { audio:Buffer.from(hit.audio), durationMs:hit.durationMs };
        }
        const [latest] = await tx.select({ id:pipelineRuns.id }).from(pipelineRuns)
          .where(and(eq(pipelineRuns.userId,user),eq(pipelineRuns.runDate,date)))
          .orderBy(sql`${pipelineRuns.startedAt} DESC NULLS LAST`, desc(pipelineRuns.id)).limit(1);
        if (latest) {
          const usd = speechCostUsd(chapter.text.length, rendered.durationMs);
          await tx.update(pipelineRuns).set({ audioCostUsd:sql`${pipelineRuns.audioCostUsd} + ${usd}` })
            .where(and(eq(pipelineRuns.userId,user),eq(pipelineRuns.id,latest.id)));
        }
        await finish("published", rendered.durationMs);
        await tx.delete(reportAudio).where(and(eq(reportAudio.userId,user),
          lt(reportAudio.reportDate,sql`(current_date - ${KEEP_DAYS}::int)`),ne(reportAudio.reportDate,date)));
        return rendered;
      });
      if (!published) throw missingChapter();
      return published;
    } catch (error) {
      // The WHERE clause never overwrites a known 'stale' outcome. If this recording itself fails,
      // keeping the existing running claim still prevents a second, potentially billable start.
      await failTenantSpeech(user,job).catch(() => {});
      throw error;
    }
  }

  async function chapterAudio(account: TenantId, date: string, key: string): Promise<SpokenAudio> {
    const user = requireTenantId(account);
    const read = await withPipelineUser(user, async (tx) => {
      const [report] = await tx.select({ json: dailyReports.reportJson }).from(dailyReports).where(reportOf(user, date)).limit(1);
      if (!report) throw new AudioError("There is no report for this day.", 404);
      const chapter = report.json ? buildChapters(report.json).find((c) => c.key === key) : undefined;
      if (!chapter) throw missingChapter();
      const [hit] = await tx.select({ audio: reportAudio.audio, durationMs: reportAudio.durationMs })
        .from(reportAudio).where(audioOf(user, date, variant, key)).limit(1);
      return hit ? { hit: { audio: Buffer.from(hit.audio), durationMs: hit.durationMs }, chapter } : { chapter };
    });
    if (read.hit) return read.hit;

    const id = JSON.stringify([user, date, key, variant]);
    const current = inFlight.get(id);
    if (current) return current;
    const pending = generate(user, date, read.chapter).finally(() => inFlight.delete(id));
    inFlight.set(id, pending);
    return pending;
  }
  return { audioManifest, chapterAudio };
}

// The only runtime speaker remains the existing server-side TTS API. Data access stays dormant
// until a route can pass a verified tenant ID; the existing single-user endpoint is not rewired.
let configured: Promise<ReturnType<typeof createTenantAudioStore>> | undefined;
function runtime() {
  return configured ??= import("../ai/openai").then(({ TTS_MODEL, TTS_VOICE, speakTracked }) =>
    createTenantAudioStore({ model:TTS_MODEL, voice:TTS_VOICE, speakTracked }));
}
export async function tenantAudioManifest(user: TenantId, date: string) {
  return (await runtime()).audioManifest(user, date);
}
export async function tenantChapterAudio(user: TenantId, date: string, key: string) {
  return (await runtime()).chapterAudio(user, date, key);
}
