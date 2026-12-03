// Only metadata and receipts live here. The key is always the verified account plus the exact
// stored chapter and speech variant. A claimed or uncertain job is never automatically taken over.
import { and, eq, sql } from "drizzle-orm";
import { audioGenerationJobs, audioProviderAttempts, dailyReports, reportAudio } from "../db/schema";
import { type TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { buildChapters, mp3DurationMs } from "./chapters";
import { speechCostUsd } from "./cost";
import type { SpokenAudio } from "./render";

export interface AudioKey { user: TenantId; date: string; key: string; variant: string }
export type AroundSpeechAttempt = (send: () => Promise<Buffer>) => Promise<Buffer>;

export const cachedChapterWhere = ({ user, date, key, variant }: AudioKey) => and(
  eq(reportAudio.userId, user), eq(reportAudio.reportDate, date),
  eq(reportAudio.chapterKey, key), eq(reportAudio.variant, variant),
);
const generationWhere = ({ user, date, key, variant }: AudioKey) => and(
  eq(audioGenerationJobs.userId, user), eq(audioGenerationJobs.reportDate, date),
  eq(audioGenerationJobs.chapterKey, key), eq(audioGenerationJobs.variant, variant),
);

type Claim = { kind: "claimed"; job: string } | { kind: "cached"; value: SpokenAudio } | { kind: "held" } | { kind: "stale" };

export async function claimTenantSpeech(input: AudioKey): Promise<Claim> {
  const { user, date, key, variant } = input;
  return withPipelineUser(user, async (tx) => {
    const cached = async () => (await tx.select({ audio: reportAudio.audio, durationMs: reportAudio.durationMs })
      .from(reportAudio).where(cachedChapterWhere(input)).limit(1))[0];
    const hit = await cached();
    if (hit) return { kind: "cached", value: { audio: Buffer.from(hit.audio), durationMs: hit.durationMs } };

    // Postgres arbitrates across pools/processes. No connection remains reserved during speech.
    const [job] = await tx.insert(audioGenerationJobs)
      .values({ userId: user, reportDate: date, chapterKey: key, variant, status: "running" })
      .onConflictDoNothing().returning({ id: audioGenerationJobs.id });

    // If a worker just finished between the first read and insert, the partial unique index no
    // longer blocks this insert. Re-read with a new READ COMMITTED statement before starting speech.
    const latest = await cached();
    const release = (jobId: string, status: "cache_hit" | "stale") =>
      tx.update(audioGenerationJobs).set({ status, finishedAt:sql`now()` })
        .where(and(generationWhere(input), eq(audioGenerationJobs.id,jobId), eq(audioGenerationJobs.status,"running")));
    if (latest) {
      if (job) await release(job.id,"cache_hit");
      return { kind: "cached", value: { audio: Buffer.from(latest.audio), durationMs: latest.durationMs } };
    }
    if (!job) return { kind: "held" };
    // A delayed worker might have found the old chapter before another worker released a
    // confirmed stale job. Verify against the current report again before paying for anything.
    const [report] = await tx.select({ json:dailyReports.reportJson }).from(dailyReports)
      .where(and(eq(dailyReports.userId,user),eq(dailyReports.reportDate,date))).limit(1);
    if (!report?.json || !buildChapters(report.json).some((chapter) => chapter.key === key)) {
      await release(job.id,"stale");
      return { kind: "stale" };
    }
    return { kind: "claimed", job: job.id };
  });
}

export async function withSpeechAttempt(
  user: TenantId, job: string, chars: number, send: Parameters<AroundSpeechAttempt>[0],
): Promise<Buffer> {
  // A 'started' row is an unresolved reservation, not a claim that the provider charged us.
  // It remains visible if the process dies before dispatch, after dispatch, or before recording a reply.
  const attempt = await withPipelineUser(user, async (tx) => {
    const [parent] = await tx.select({ id: audioGenerationJobs.id }).from(audioGenerationJobs)
      .where(and(eq(audioGenerationJobs.userId, user), eq(audioGenerationJobs.id, job), eq(audioGenerationJobs.status, "running")))
      .limit(1);
    if (!parent) throw new Error("Audio generation is no longer running");
    const [fresh] = await tx.insert(audioProviderAttempts).values({ userId:user, jobId:job, chars, status:"started" })
      .returning({ id: audioProviderAttempts.id });
    if (!fresh) throw new Error("Could not record an audio attempt");
    return fresh.id;
  });
  async function finish(result: { status:"failed" } | { status:"succeeded"; durationMs:number; estimatedCostUsd:number }) {
    // For a failed network attempt the provider charge is unknown; never record zero as fact.
    const updated = await withPipelineUser(user, (tx) => tx.update(audioProviderAttempts)
      .set({ ...result, finishedAt:sql`now()` })
      .where(and(eq(audioProviderAttempts.userId, user), eq(audioProviderAttempts.jobId, job),
        eq(audioProviderAttempts.id, attempt), eq(audioProviderAttempts.status, "started")))
      .returning({ id: audioProviderAttempts.id }));
    if (!updated.length) throw new Error("Could not finalize an audio attempt");
  }

  let value: Buffer;
  try { value = await send(); }
  catch (error) {
    await finish({ status:"failed" });
    throw error; // Only the actual provider error can reach the adapter's existing retry logic.
  }
  const durationMs = mp3DurationMs(value);
  await finish({ status:"succeeded", durationMs, estimatedCostUsd:speechCostUsd(chars,durationMs) });
  return value;
}

export async function failTenantSpeech(user: TenantId, job: string): Promise<void> {
  await withPipelineUser(user, (tx) => tx.update(audioGenerationJobs).set({ status:"failed", finishedAt:sql`now()` })
    .where(and(eq(audioGenerationJobs.userId,user),eq(audioGenerationJobs.id,job),
      eq(audioGenerationJobs.status,"running"))));
}
