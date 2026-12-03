// The legacy (owner-bridge) writers against the migrated keys: every upsert names `user_id` in its
// conflict target and relies on the session default for it. A target left on the old key throws here.
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { BRIDGE_OWNER_ID, useTestDatabase } from "./fixtures/database";
import { setPrivateEnv } from "./fixtures/dashboard";
import { ALL_TABLE_GRANTS, useAppConnection } from "./fixtures/app-connection";
import { requireTenantId } from "../src/db/tenant-id";

process.env.OPENAI_API_KEY ??= "synthetic-key-for-import";
const database = await useTestDatabase();
await useAppConnection(database, ALL_TABLE_GRANTS);
setPrivateEnv();
const owner = requireTenantId(BRIDGE_OWNER_ID);

let relationship = "colleague";
mock.module("../src/ai/openai", () => ({ extractJson: async () => ({ relationship, spam_or_irrelevant: false }) }));

const { db, rawItems, extractions, sourceQuality, sourceDailyScores, contacts, dailyReports, promptVersions } = await import("../src/db");
const { eq } = await import("drizzle-orm");
const sql = database.sql;
const OWNER = (await import("../src/db/owner")).ownerUserId();

const ownerOf = (table: string) => sql.unsafe(`select distinct user_id from ${table}`).then((rows: { user_id: string }[]) => rows.map((r) => r.user_id));

beforeEach(async () => {
  await sql`truncate raw_items, source_quality, source_daily_scores, contacts, daily_reports, notification_reads, user_settings, prompt_versions, disabled_skills, enabled_skills cascade`;
});

describe("dashboard writers", () => {
  test("setSourceActive upserts on (user_id, source_name)", async () => {
    const { setSourceActive } = await import("../dashboard/src/lib/server/sources");
    const owner = requireTenantId(BRIDGE_OWNER_ID);
    await setSourceActive(owner, "Digest", false, "noisy");
    await setSourceActive(owner, "Digest", true);
    const rows = await db.select().from(sourceQuality);
    expect(rows.map((r) => [r.sourceName, r.isActive, r.userId])).toEqual([["Digest", true, BRIDGE_OWNER_ID]]);
  });

  test("acknowledgeNotification upserts on (user_id, notification_key)", async () => {
    const { acknowledgeNotification } = await import("../dashboard/src/lib/server/notifications");
    await acknowledgeNotification(owner, "report:2026-10-05");
    await acknowledgeNotification(owner, "report:2026-10-05");
    expect(await sql`select notification_key from notification_reads`).toEqual([{ notification_key: "report:2026-10-05" }]);
    expect(await ownerOf("notification_reads")).toEqual([BRIDGE_OWNER_ID]);
  });

  test("saveLanguages keeps one settings row per owner", async () => {
    const { saveLanguages, loadSettings } = await import("../dashboard/src/lib/server/settings");
    await saveLanguages(owner, { uiLanguage: "de" });
    await saveLanguages(owner, { contentLanguage: "fr" });
    expect(await loadSettings(owner)).toEqual({ uiLanguage: "de", contentLanguage: "fr" });
    expect(await sql`select id, user_id from user_settings`).toEqual([{ id: 1, user_id: BRIDGE_OWNER_ID }]);
  });
});

describe("pipeline writers", () => {
  test("writeSourceDailyScores upserts both the daily score and the rolling source row", async () => {
    const { writeSourceDailyScores } = await import("../src/pipeline/phase6/source-scoring");
    const today = new Date().toISOString().slice(0, 10); // inside the rolling 30-day window
    const [raw] = await db.insert(rawItems).values({ runDate: today, sourceType: "newsletter", sourceName: "Digest", messageId: "m1" }).returning();
    await db.insert(extractions).values({ rawItemId: raw.id, runDate: today, relevanceScore: 4 });
    await writeSourceDailyScores(owner, today, false);
    await writeSourceDailyScores(owner, today, false);
    expect(await db.select().from(sourceDailyScores)).toHaveLength(1);
    const quality = await db.select().from(sourceQuality);
    expect(quality).toHaveLength(1);
    expect(quality[0].compositeScore30d).not.toBeNull();
  });

  test("runPhase6 rewrites the day's report on (user_id, report_date)", async () => {
    const { runPhase6 } = await import("../src/pipeline/phase6-memory");
    const synthesis = { section1: "First section", section2: "Second section", news: "", tokensIn: 1, tokensOut: 2, aiCalls: 3 };
    await runPhase6(owner, "2026-10-05", synthesis, 0, 0);
    await runPhase6(owner, "2026-10-05", { ...synthesis, section1: "Rewritten section" }, 0, 0);
    const rows = await db.select().from(dailyReports);
    expect(rows).toHaveLength(1);
    expect(rows[0].fullReport).toContain("Rewritten section");
    expect(rows[0].userId).toBe(BRIDGE_OWNER_ID);
  });

  test("teachContact updates a contact on (user_id, identifier) unless it is locked", async () => {
    const { teachContact } = await import("../src/questions/teach-contact");
    const owner = (await import("../src/db/tenant-id")).requireTenantId(BRIDGE_OWNER_ID);
    await teachContact(owner, "anna@example.com", "she is my colleague", "2026-10-05");
    relationship = "friend";
    await teachContact(owner, "anna@example.com", "actually a friend", "2026-10-06");
    expect((await db.select().from(contacts)).map((c) => c.relationship)).toEqual(["friend"]);
    await db.update(contacts).set({ locked: true });
    relationship = "stranger";
    await teachContact(owner, "anna@example.com", "never mind", "2026-10-07");
    expect((await db.select().from(contacts)).map((c) => c.relationship)).toEqual(["friend"]);
  });

  test("raw_items is unique per owner and message id, whichever writer inserts it", async () => {
    await db.insert(rawItems).values({ runDate: "2026-10-05", sourceType: "newsletter", messageId: "same" });
    const again = await db.insert(rawItems).values({ runDate: "2026-10-05", sourceType: "newsletter", messageId: "same" })
      .onConflictDoNothing({ target: [rawItems.userId, rawItems.messageId] }).returning({ id: rawItems.id });
    expect(again).toEqual([]);
    expect(await db.select().from(rawItems).where(eq(rawItems.messageId, "same"))).toHaveLength(1);
  });

  test("ingestRssFeeds stores each item once", async () => {
    const { ingestRssFeeds } = await import("../src/ingest/rss");
    const item = (id: string) => `<item><title>T${id}</title><guid>g${id}</guid><link>https://example.test/${id}</link><pubDate>${new Date().toUTCString()}</pubDate><description>body ${id}</description></item>`;
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: () => new Response(`<?xml version="1.0"?><rss version="2.0"><channel><title>F</title>${item("1")}${item("2")}</channel></rss>`, { headers: { "content-type": "application/rss+xml" } }),
    });
    try {
      const feeds = [{ sourceName: "Feed", url: `http://127.0.0.1:${server.port}/rss` }];
      await sql`insert into rss_feeds (source_name, url) values ('Feed', ${feeds[0].url})`;
      expect((await ingestRssFeeds(owner, "2026-10-05", feeds)).count).toBe(2);
      expect((await ingestRssFeeds(owner, "2026-10-05", feeds)).count).toBe(0);
      expect(await sql`select count(*)::int as n from raw_items`).toEqual([{ n: 2 }]);
    } finally { server.stop(true); }
  });
});

describe("single-owner configuration writers", () => {
  test("setSkillEnabled is idempotent on (user_id, skill_name) in both tables", async () => {
    const { setSkillEnabled } = await import("../src/skills/overrides");
    await setSkillEnabled(OWNER, "list_notes", false);
    await setSkillEnabled(OWNER, "list_notes", false);
    await setSkillEnabled(OWNER, "send_email", true);
    await setSkillEnabled(OWNER, "send_email", true);
    expect(await sql`select skill_name from disabled_skills`).toEqual([{ skill_name: "list_notes" }]);
    expect(await sql`select skill_name from enabled_skills`).toEqual([{ skill_name: "send_email" }]);
  });

  test("prompt versions number per owner and section, and only one is active", async () => {
    const { createPromptVersion, approvePromptVersion } = await import("../src/ai/prompt-store");
    const first = await createPromptVersion(OWNER, { section: "section1", promptText: "one" });
    const second = await createPromptVersion(OWNER, { section: "section1", promptText: "two" });
    expect([first.version, second.version]).toEqual([1, 2]);
    await approvePromptVersion(OWNER, first.id);
    await approvePromptVersion(OWNER, second.id);
    const rows = await db.select().from(promptVersions).orderBy(promptVersions.version);
    expect(rows.map((r) => [r.version, r.active])).toEqual([[1, false], [2, true]]);
    await expect((async () => { await sql`update prompt_versions set active = true where version = 1`; })()).rejects.toThrow(/prompt_versions_one_active/);
  });
});
