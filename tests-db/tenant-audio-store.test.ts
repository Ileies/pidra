// Migrated PG and a real restricted login; the only speaker used here is an injected synthetic callback.
import { afterAll, expect, test } from "bun:test";
import { requireTenantId, type TenantId } from "../src/db/tenant-id";
import type { ReportJson } from "../src/pipeline/report-json";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";
import { createTenantAppRole } from "./fixtures/tenant-app-role";

const database = await createLegacyDatabase(process.env.PIDRA_TEST_DATABASE_URL ?? "");
afterAll(database.close);
const { sql } = database;
const migrations = await readMigrations();
const alpha = requireTenantId(crypto.randomUUID());
const beta = requireTenantId(crypto.randomUUID());
const owner = { id: alpha, email: "alpha@example.invalid" };
const model = "fictional-model";
const voice = "fictional-voice";
const variant = `${model}:${voice}`;
const cachedDay = "2095-07-01";
const playbackDay = "2095-07-02";
const ownerDay = "2095-07-03";
const revisedDay = "2095-07-04";
const acrossWorkersDay = "2095-07-05";
const retryDay = "2095-07-06";
const unresolvedDay = "2095-07-07";
const supersededDay = "2095-07-08";
const oldDay = "2001-01-01";

function report(date: string, reader: string): ReportJson {
  return {
    version: 2, date, personal: [{ urgency: "high", entries: [{ md: "Identical but independently owned chapter.", refIds: [] }] }],
    news: [{ group: "News", entries: [{ md: reader + " chapter.", refIds: [] }] }],
    intel: [], alsoNoted: [],
  };
}

await runMigrations(sql, migrations, { through: 1 });
await sql`INSERT INTO users (id,email,email_verified_at,role) VALUES (${alpha},${owner.email},now(),'admin')`;
const sessionRoles = await makeFixtureSessionRoles(sql);
await runMigrations(sql, migrations, { through: 23, owner, enforce:true, sessionRoles });
await sql`INSERT INTO users (id,email) VALUES (${beta},'beta@example.invalid')`;
const app = await createTenantAppRole(database, {
  daily_reports: ["SELECT"], report_audio: ["SELECT","INSERT","DELETE"], pipeline_runs: ["SELECT","UPDATE"],
  audio_generation_jobs:["SELECT","INSERT","UPDATE"], audio_provider_attempts:["SELECT","INSERT","UPDATE"],
  user_settings:["SELECT"], pipeline_run_steps:["SELECT"],
});
process.env.DATABASE_URL = app.url;
const { createAudioStore: createTenantAudioStore } = await import("../src/audio/store");
const { buildChapters } = await import("../src/audio/chapters");
const { claimTenantSpeech } = await import("../src/audio/tenant-generation");

async function putReport(user: TenantId, date: string, reader: string) {
  await sql`INSERT INTO daily_reports(user_id,report_date,report_json) VALUES (${user},${date},${JSON.stringify(report(date,reader))}::text::jsonb)
    ON CONFLICT(user_id,report_date) DO UPDATE SET report_json=EXCLUDED.report_json`;
}
for (const date of [cachedDay, playbackDay]) {
  await putReport(alpha, date, "alpha");
  await putReport(beta, date, "beta");
}
await putReport(alpha, ownerDay, "alpha");
await putReport(alpha, revisedDay, "alpha");
await putReport(alpha, acrossWorkersDay, "alpha");
await putReport(alpha, retryDay, "alpha");
await putReport(alpha, unresolvedDay, "alpha");
await putReport(beta, unresolvedDay, "beta");
await putReport(alpha, supersededDay, "revised before claim");

const firstKey = (day: string) => buildChapters(report(day, "ignored"))[0].key;
await sql`INSERT INTO report_audio (user_id,report_date,chapter_key,variant,audio,duration_ms,chars) VALUES
  (${alpha},${cachedDay},${firstKey(cachedDay)},${variant},decode('1111','hex'),1234,100),
  (${alpha},${oldDay},'archived-alpha',${variant},decode('2222','hex'),500,100),
  (${beta},${oldDay},'archived-beta',${variant},decode('3333','hex'),500,100)`;
await sql`INSERT INTO pipeline_runs (user_id,run_date,status,started_at) VALUES
  (${alpha},${playbackDay},'completed','2095-07-02T03:00:00Z'),
  (${alpha},${playbackDay},'completed','2095-07-02T06:00:00Z'),
  (${beta},${playbackDay},'completed','2095-07-02T08:00:00Z'),
  (${alpha},${revisedDay},'completed','2095-07-04T07:00:00Z'),
  (${alpha},${acrossWorkersDay},'completed','2095-07-05T07:00:00Z')`;

const jobEvents = (day: string) => sql`
  SELECT user_id,status,published_duration_ms FROM audio_generation_jobs WHERE report_date=${day}
  ORDER BY user_id,started_at,id`;
const attempts = (day: string) => sql`
  SELECT p.user_id,p.status,p.duration_ms,p.estimated_cost_usd::float8
  FROM audio_provider_attempts p JOIN audio_generation_jobs j ON j.user_id=p.user_id AND j.id=p.job_id
  WHERE j.report_date=${day} ORDER BY p.user_id,p.started_at,p.id`;

const noSpeech = createTenantAudioStore({ model, voice, speak: async () => { throw new Error("unexpected external request"); } });

test("same-day manifests and existing MP3 read expose only the verified tenant's chapter metadata and cache", async () => {
  const a = await noSpeech.audioManifest(alpha, cachedDay);
  const b = await noSpeech.audioManifest(beta, cachedDay);
  expect(a.voice).toBe(voice);
  expect(a.chapters[0]).toMatchObject({key: firstKey(cachedDay), cached: true, durationMs: 1234});
  expect(b.chapters[0]).toMatchObject({key: a.chapters[0].key, cached: false});
  expect(b.chapters[0].durationMs).not.toBe(a.chapters[0].durationMs);
  expect(a.chapters[1].key).not.toBe(b.chapters[1].key);
  expect((await noSpeech.chapterAudio(alpha,cachedDay,a.chapters[0].key)).audio.toString("hex")).toBe("1111");
  await expect(noSpeech.chapterAudio(beta,cachedDay,a.chapters[1].key)).rejects.toMatchObject({status: 409});
  await expect(noSpeech.audioManifest(beta,ownerDay)).rejects.toMatchObject({status: 404});
});

test("in-flight output is separate even for identical text/date/key; cache and usage book to only the owner", async () => {
  const entered = Promise.withResolvers<void>();
  const both = Promise.withResolvers<void>();
  const finishA = Promise.withResolvers<void>();
  const finishB = Promise.withResolvers<void>();
  let calls = 0;
  const store = createTenantAudioStore({
    model, voice, speak: async () => {
      const current = ++calls;
      if (current === 1) { entered.resolve(); await finishA.promise; }
      if (current === 2) { both.resolve(); await finishB.promise; }
      return Buffer.alloc(current * 16000, current);
    },
  });
  const a = store.chapterAudio(alpha, playbackDay, firstKey(playbackDay));
  let b: ReturnType<typeof store.chapterAudio> | undefined;
  let replay: ReturnType<typeof store.chapterAudio> | undefined;
  try {
    await entered.promise;
    // At the awaited "network" call the app role must hold no transaction idle on any connection.
    const [activity] = await sql`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE usename=${app.role} AND state='idle in transaction'`;
    expect(activity.n).toBe(0);
    replay = store.chapterAudio(alpha, playbackDay, firstKey(playbackDay));
    b = store.chapterAudio(beta, playbackDay, firstKey(playbackDay));
    const reached = await Promise.race([both.promise.then(() => true), Bun.sleep(3000).then(() => false)]);
    expect(reached).toBe(true);
    finishA.resolve();
    const [first, same] = await Promise.all([a, replay]);
    expect(first.audio[0]).toBe(1);
    expect(same.audio[0]).toBe(1);
    // Alice's successful new chapter prunes only her archived rows. Bob is still at the provider.
    expect((await sql`SELECT user_id FROM report_audio WHERE report_date=${oldDay}`)[0].user_id).toBe(beta);
    expect((await sql`SELECT audio_cost_usd FROM pipeline_runs WHERE user_id=${beta} AND run_date=${playbackDay}`)[0].audio_cost_usd).toBe(0);
    finishB.resolve();
    const second = await b;
    expect(second.audio[0]).toBe(2);
    expect(second.durationMs).toBe(2000);
    expect(calls).toBe(2);
    const results = await sql<{ user_id: string; audio_cost_usd: number }[]>`
      SELECT user_id,audio_cost_usd FROM pipeline_runs WHERE run_date=${playbackDay} ORDER BY started_at`;
    expect(results[0].audio_cost_usd).toBe(0);
    expect(results[1].audio_cost_usd).toBeGreaterThan(0);
    expect(results[2].audio_cost_usd).toBeGreaterThan(results[1].audio_cost_usd);
    expect((await noSpeech.chapterAudio(alpha,playbackDay,firstKey(playbackDay))).audio[0]).toBe(1);
    expect((await noSpeech.chapterAudio(beta,playbackDay,firstKey(playbackDay))).audio[0]).toBe(2);
    const replayCosts = await sql`SELECT user_id,audio_cost_usd FROM pipeline_runs WHERE run_date=${playbackDay} ORDER BY started_at`;
    expect(replayCosts).toEqual(results);
    expect(await sql`SELECT user_id,duration_ms FROM report_audio WHERE report_date=${playbackDay} ORDER BY duration_ms`)
      .toEqual([{ user_id:alpha,duration_ms:1000 },{ user_id:beta,duration_ms:2000 }]);
    expect(await jobEvents(playbackDay)).toEqual(expect.arrayContaining([
      { user_id:alpha,status:"published",published_duration_ms:1000 },
      { user_id:beta,status:"published",published_duration_ms:2000 },
    ]));
    expect(await attempts(playbackDay)).toEqual(expect.arrayContaining([
      { user_id:alpha,status:"succeeded",duration_ms:1000,estimated_cost_usd:expect.any(Number) },
      { user_id:beta,status:"succeeded",duration_ms:2000,estimated_cost_usd:expect.any(Number) },
    ]));
    expect(await attempts(playbackDay)).toHaveLength(2);
  } finally {
    finishA.resolve(); finishB.resolve();
    await Promise.allSettled([a,b,replay]);
  }
});

test("a report edit during synthesis does not publish an old chapter", async () => {
  const restoring = createTenantAudioStore({
    model, voice, speak: async () => {
      // The fake provider can independently replace the report; no scoped DB transaction is held.
      await putReport(alpha,revisedDay,"updated alpha text");
      return Buffer.alloc(16000);
    },
  });
  const stale = buildChapters(report(revisedDay,"alpha"))[1].key;
  await expect(restoring.chapterAudio(alpha,revisedDay,stale)).rejects.toMatchObject({status: 409});
  expect(await sql`SELECT chapter_key FROM report_audio WHERE report_date=${revisedDay}`).toHaveLength(0);
  // The original cache-success total still excludes stale output. The independent ledger does not.
  expect(await sql`SELECT audio_cost_usd FROM pipeline_runs WHERE run_date=${revisedDay}`).toEqual([{ audio_cost_usd:0 }]);
  expect(await jobEvents(revisedDay)).toEqual([{ user_id:alpha,status:"stale",published_duration_ms:null }]);
  expect(await attempts(revisedDay)).toEqual([
    { user_id:alpha,status:"succeeded",duration_ms:1000,estimated_cost_usd:expect.any(Number) },
  ]);
});

test("separate workers cannot both start a first generation; the second later plays the committed cache", async () => {
  const entered = Promise.withResolvers<void>();
  const firstDone = Promise.withResolvers<void>();
  let calls = 0;
  const one = createTenantAudioStore({ model, voice, speak: async () => {
    calls++;
    entered.resolve();
    await firstDone.promise;
    return Buffer.alloc(16000, 0x44);
  }});
  const two = createTenantAudioStore({ model, voice, speak: async () => {
    calls++;
    throw new Error("a competing worker spent money");
  }});
  const key = firstKey(acrossWorkersDay);
  const first = one.chapterAudio(alpha, acrossWorkersDay, key);
  try {
    expect(await Promise.race([entered.promise.then(() => true), Bun.sleep(3000).then(() => false)])).toBe(true);
    await expect(two.chapterAudio(alpha, acrossWorkersDay, key)).rejects.toMatchObject({ status:409 });
    expect(calls).toBe(1);
    expect(await jobEvents(acrossWorkersDay)).toEqual([{ user_id:alpha,status:"running",published_duration_ms:null }]);
    expect(await attempts(acrossWorkersDay)).toEqual([
      { user_id:alpha,status:"started",duration_ms:null,estimated_cost_usd:null },
    ]);
    firstDone.resolve();
    const winner = await first;
    expect(winner.audio[0]).toBe(0x44);
    const before = await sql`SELECT audio_cost_usd FROM pipeline_runs WHERE run_date=${acrossWorkersDay}`;
    expect(before[0].audio_cost_usd).toBeGreaterThan(0);
    expect(await two.chapterAudio(alpha, acrossWorkersDay, key)).toEqual(winner);
    expect(await sql`SELECT duration_ms FROM report_audio WHERE report_date=${acrossWorkersDay}`).toEqual([{duration_ms:1000}]);
    expect(await sql`SELECT audio_cost_usd FROM pipeline_runs WHERE run_date=${acrossWorkersDay}`).toEqual(before);
    expect(await attempts(acrossWorkersDay)).toHaveLength(1);
  } finally {
    firstDone.resolve();
    await Promise.allSettled([first]);
  }
});

test("records each already authorized retry separately; retained meter survives cache deletion", async () => {
  let calls = 0;
  const retrying = createTenantAudioStore({ model,voice,speakTracked:async (_text, around) => {
    await expect(around(async () => { calls++; throw new Error("fixture outage"); })).rejects.toThrow("fixture outage");
    return around(async () => { calls++; return Buffer.alloc(32000); });
  }});
  const key = firstKey(retryDay);
  expect((await retrying.chapterAudio(alpha,retryDay,key)).durationMs).toBe(2000);
  expect(calls).toBe(2);
  expect(await attempts(retryDay)).toEqual([
    { user_id:alpha,status:"failed",duration_ms:null,estimated_cost_usd:null },
    { user_id:alpha,status:"succeeded",duration_ms:2000,estimated_cost_usd:expect.any(Number) },
  ]);
  expect(await jobEvents(retryDay)).toEqual([{ user_id:alpha,status:"published",published_duration_ms:2000 }]);
  // Simulates retention; neither the duration nor the uncertain cost outcome lived only in the cache.
  await sql`DELETE FROM report_audio WHERE user_id=${alpha} AND report_date=${retryDay}`;
  expect(await attempts(retryDay)).toHaveLength(2);
  expect(await jobEvents(retryDay)).toEqual([{ user_id:alpha,status:"published",published_duration_ms:2000 }]);
});

test("an unresolved old attempt is never reclaimed automatically, even though another account may speak the same key", async () => {
  const key = firstKey(unresolvedDay);
  const [unknown] = await sql`
    INSERT INTO audio_generation_jobs (user_id,report_date,chapter_key,variant,status,started_at)
    VALUES (${alpha},${unresolvedDay},${key},${variant},'running',now()-interval '1 day') RETURNING id`;
  await sql`INSERT INTO audio_provider_attempts (user_id,job_id,chars,status,started_at)
    VALUES (${alpha},${unknown.id},42,'started',now()-interval '1 day')`;
  await expect(noSpeech.chapterAudio(alpha,unresolvedDay,key)).rejects.toMatchObject({status:409});
  const betaSpeech = createTenantAudioStore({ model, voice, speak: async () => Buffer.alloc(16000,0x42) });
  expect((await betaSpeech.chapterAudio(beta,unresolvedDay,key)).audio[0]).toBe(0x42);
  expect(await attempts(unresolvedDay)).toEqual(expect.arrayContaining([
    { user_id:alpha,status:"started",duration_ms:null,estimated_cost_usd:null },
    { user_id:beta,status:"succeeded",duration_ms:1000,estimated_cost_usd:expect.any(Number) },
  ]));
});

test("a delayed worker rechecks an obsolete chapter before any provider attempt", async () => {
  const obsolete = buildChapters(report(supersededDay,"before revision"))[1].key;
  expect(await claimTenantSpeech({user:alpha,date:supersededDay,key:obsolete,variant})).toEqual({kind:"stale"});
  expect(await attempts(supersededDay)).toEqual([]);
  expect(await jobEvents(supersededDay)).toEqual([{user_id:alpha,status:"stale",published_duration_ms:null}]);
});
