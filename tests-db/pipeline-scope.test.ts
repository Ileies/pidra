// The account scope of the pipeline stores that have no test of their own: with two accounts holding the
// same dates, sources and message ids, every converted function reads and writes only its caller's rows.
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { BRIDGE_OWNER_ID, useTestDatabase } from "./fixtures/database";
import { superuserSql, useAppConnection } from "./fixtures/app-connection";
import { requireTenantId } from "../src/db/tenant-id";

process.env.OPENAI_API_KEY ??= "synthetic-key-for-import";
let extractCalls = 0;
mock.module("../src/ai/openai", () => ({
  extractJson: async () => {
    extractCalls++;
    return { items: [{ headline: "One", topic_tags: [], key_claim: "First", entities: [], relevance_score: 4 }], skip_reason: null };
  },
}));

const database = await useTestDatabase();
await useAppConnection(database, {
  raw_items: ["SELECT", "INSERT", "UPDATE"], extractions: ["SELECT", "INSERT", "UPDATE", "DELETE"], source_quality: ["SELECT", "INSERT", "UPDATE"],
  source_daily_scores: ["SELECT", "INSERT", "UPDATE"], contacts: ["SELECT", "UPDATE"], active_topics: ["SELECT", "UPDATE"],
  email_accounts: ["SELECT"], prompt_versions: ["SELECT"], notes: ["SELECT"], note_loads: ["SELECT", "INSERT", "UPDATE"],
  feedback_events: ["SELECT"], daily_reports: ["SELECT"],
});
const su = superuserSql(database);
const owner = requireTenantId(BRIDGE_OWNER_ID);
const other = requireTenantId(crypto.randomUUID());
await su`insert into users (id, email) values (${other}, 'other@example.test')`;

const { storeSms } = await import("../src/ingest/sms");
const { runPhase2 } = await import("../src/pipeline/phase2-extract");
const { persistGate } = await import("../src/pipeline/gate-items");
const { ageTopics } = await import("../src/pipeline/topic-lifecycle");
const { runWeeklySourceScoring } = await import("../src/pipeline/weekly-source-scoring");
const { incrementContactEmailCounts } = await import("../src/pipeline/phase6/contacts");
const { resolveReportRefs } = await import("../src/pipeline/phase6/refs");
const { staleContextCandidates } = await import("../src/pipeline/stale-context-questions");

const DAY = "2026-10-05";

beforeEach(async () => {
  extractCalls = 0;
  await su`truncate raw_items, extractions, source_quality, source_daily_scores, contacts, active_topics, notes cascade`;
});

async function newsletter(user: string, messageId: string) {
  const [row] = await su`insert into raw_items (user_id, run_date, source_type, source_name, message_id, raw_content)
    values (${user}, ${DAY}, 'newsletter', 'Weekly', ${messageId}, 'body') returning id`;
  return row.id as string;
}

describe("storeSms", () => {
  test("the same message is stored once per account, and a repeat is a duplicate only for its own account", async () => {
    const payload = { from: "+41790000000", body: "hi", timestamp: 1_790_000_000_000 };
    expect(await storeSms(owner, payload)).toBe("stored");
    expect(await storeSms(owner, payload)).toBe("duplicate");
    expect(await storeSms(other, payload)).toBe("stored");
    expect(await su`select user_id from raw_items order by user_id`).toHaveLength(2);
  });
});

describe("runPhase2", () => {
  test("extracts only the caller's raw items and leaves another account's untouched", async () => {
    const mine = await newsletter(owner, "mine");
    const theirs = await newsletter(other, "theirs");
    await runPhase2(owner, DAY);

    expect(extractCalls).toBe(1);
    expect((await su`select raw_item_id, user_id from extractions`).map((r: { raw_item_id: string; user_id: string }) => [r.raw_item_id, r.user_id])).toEqual([[mine, owner]]);
    expect(await su`select id from extractions where raw_item_id = ${theirs}`).toHaveLength(0);

    await runPhase2(owner, DAY);
    expect(extractCalls).toBe(1);
  });
});

describe("gate, refs and memory", () => {
  test("persistGate writes only the caller's extraction, resolveReportRefs sees only its ids", async () => {
    const mineRaw = await newsletter(owner, "mine");
    const theirRaw = await newsletter(other, "theirs");
    const [mine] = await su`insert into extractions (user_id, raw_item_id, run_date) values (${owner}, ${mineRaw}, ${DAY}) returning id`;
    const [theirs] = await su`insert into extractions (user_id, raw_item_id, run_date) values (${other}, ${theirRaw}, ${DAY}) returning id`;
    const item = (id: string) => ({ extraction: { id }, sourceName: "Weekly", sourceType: "newsletter", gate: { effectiveRelevance: 4, passed: true, reason: "passed", detail: {} } }) as never;

    await persistGate(owner, [item(mine.id), item(theirs.id)], new Map());
    const flags = await su`select id, gate_passed from extractions`;
    expect(Object.fromEntries(flags.map((r: { id: string; gate_passed: boolean | null }) => [r.id, r.gate_passed]))).toEqual({ [mine.id]: true, [theirs.id]: null });

    const report = `x <!--refs:${mine.id},${theirs.id}-->`;
    expect((await resolveReportRefs(owner, report, DAY)).includedIds).toEqual([mine.id]);
  });

  test("ageTopics and the weekly scoring change only the caller's rows", async () => {
    for (const user of [owner, other]) {
      await su`insert into active_topics (user_id, headline, domain, first_seen, last_updated, status) values (${user}, 'Old', 'AI', '2026-01-01', '2026-01-02', 'active')`;
      await su`insert into source_quality (user_id, source_name, composite_score_30d) values (${user}, 'Weekly', 3)`;
    }
    await ageTopics(owner, DAY);
    await runWeeklySourceScoring(owner);

    expect(await su`select user_id, status from active_topics order by status`).toEqual(
      [{ user_id: owner, status: "dormant" }, { user_id: other, status: "active" }].sort((a, b) => a.status.localeCompare(b.status)),
    );
    const trust = await su`select user_id, trust_score from source_quality`;
    const byUser = Object.fromEntries(trust.map((r: { user_id: string; trust_score: number }) => [r.user_id, r.trust_score]));
    expect(byUser[owner]).not.toBe(byUser[other]);
  });

  test("email counts of the day are added to the caller's contacts only", async () => {
    for (const user of [owner, other]) {
      await su`insert into contacts (user_id, identifier, name) values (${user}, 'anna@example.com', 'Anna')`;
    }
    await su`insert into raw_items (user_id, run_date, source_type, source_name, message_id) values (${owner}, ${DAY}, 'personal_email', 'anna@example.com', 'a1')`;
    await incrementContactEmailCounts(owner, DAY);

    expect(await su`select user_id, email_count from contacts order by email_count`).toEqual([
      { user_id: other, email_count: 0 }, { user_id: owner, email_count: 1 },
    ]);
  });

  test("a flagged mail only matches the caller's own contact", async () => {
    const raw = await su`insert into raw_items (user_id, run_date, source_type, source_name, message_id) values (${other}, ${DAY}, 'personal_email', 'anna@example.com', 'x1') returning id`;
    await su`insert into extractions (user_id, raw_item_id, run_date, extracted_json) values (${other}, ${raw[0].id}, ${DAY}, '{"context_conflict": true}'::jsonb)`;
    await su`insert into contacts (user_id, identifier, name, relationship, first_seen) values (${owner}, 'anna@example.com', 'Anna', 'friend', '2026-01-01')`;
    expect(await staleContextCandidates(owner, DAY, new Set())).toEqual([]);
  });
});
