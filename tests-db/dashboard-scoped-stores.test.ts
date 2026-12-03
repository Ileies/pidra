// The dashboard's per-account stores and routes with two accounts and no ambient `app.user_id`:
// account B can neither read nor change account A's rows through any of them, and A's own view is intact.
import { describe, expect, test } from "bun:test";
import { makeEvent } from "./fixtures/dashboard";
import { useTestDatabase } from "./fixtures/database";
import { harnessSql, useAppLogin } from "./fixtures/app-login";
import { requireTenantId } from "../src/db/tenant-id";

const database = await useTestDatabase({ owner: false });
await useAppLogin(database);
const seed = harnessSql(database);

const A = requireTenantId("00000000-0000-4000-8000-00000000000a");
const B = requireTenantId("00000000-0000-4000-8000-00000000000b");
for (const [id, email] of [[A, "a@example.test"], [B, "b@example.test"]]) {
  await seed`insert into users (id, email, email_verified_at, role) values (${id}, ${email}, now(), 'user')`;
}
const asUser = (user: string) => ({ session: { id: `session-${user}`, user } });
const route = (path: string) => import(`../dashboard/src/routes/${path}`);

const newsletters = await import("../dashboard/src/lib/server/newsletters");
const sources = await import("../dashboard/src/lib/server/sources");
const scores = await import("../dashboard/src/lib/server/sourceScores");
const chat = await import("../dashboard/src/lib/server/chatConversations");
const triage = await import("../dashboard/src/lib/server/triage");
const searchStore = await import("../dashboard/src/lib/server/search");
const runsStore = await import("../dashboard/src/lib/server/runs");
const contextBuilder = await import("../dashboard/src/lib/server/contextBuilder");
const tenantExtractions = await import("../dashboard/src/lib/server/tenantExtractions");

const day = new Date().toISOString().slice(0, 10);
const [rawA] = await seed`insert into raw_items (user_id, run_date, source_type, source_name, raw_content)
  values (${A}, ${day}, 'newsletter', 'Digest', 'Subject: Hello A\nFrom: sender@example.test\n\nSECRET-A-BODY') returning id`;
const [extA] = await seed`insert into extractions (user_id, raw_item_id, run_date, extracted_json)
  values (${A}, ${rawA!.id}, ${day}, ${JSON.stringify({ headline: "Quokka merger", key_claim: "A quokka claim" })}::text::jsonb) returning id`;
await seed`insert into feedback_events (user_id, extraction_id, event_type, signal_value) values (${A}, ${extA!.id}, 'explicit_plus', 1)`;
await seed`insert into daily_reports (user_id, report_date, full_report) values (${A}, ${day}, 'Quokka report text')`;
await seed`insert into notes (user_id, content, scope, created_by) values (${A}, 'Quokka note', 'global', 'user')`;
const [runA] = await seed`insert into pipeline_runs (user_id, run_date, status, step_errors) values (${A}, ${day}, 'failed', '[{"step":"x"}]'::jsonb) returning id`;
await seed`insert into source_quality (user_id, source_name, is_active) values (${A}, 'Digest', true)`;
await seed`insert into source_daily_scores (user_id, source_name, run_date, items_received) values (${A}, 'Digest', ${day}, 3)`;
await seed`insert into rss_feeds (user_id, source_name, url) values (${A}, 'Digest', 'https://example.com/a')`;
await seed`insert into newsletter_sender_rules (user_id, match_kind, pattern, source_name) values (${A}, 'domain', 'news.example.com', 'Digest')`;
await seed`insert into ingest_drops (user_id, run_date, reason, subject) values (${A}, ${day}, 'empty_content', 'Dropped A')`;
const [chatA] = await seed`insert into chat_conversations (user_id, title) values (${A}, 'Chat of A') returning id`;
await seed`insert into chat_messages (user_id, conversation_id, role, content) values (${A}, ${chatA!.id}, 'user', 'CHAT-A-MESSAGE')`;
await seed`insert into questions (user_id, kind, question, first_asked, last_asked, status) values (${A}, 'chat', 'Open question of A', ${day}, ${day}, 'open'), (${A}, 'chat', 'Closed question of A', ${day}, ${day}, 'dismissed')`;
await seed`insert into skill_executions (user_id, run_date, skill_name, status) values (${A}, ${day}, 'add_note', 'pending'), (${A}, ${day}, 'add_note', 'executed')`;
const [topicA] = await seed`insert into active_topics (user_id, headline, domain, first_seen, last_updated, status) values (${A}, 'Topic of A', 'tech', ${day}, ${day}, 'active') returning id`;
await seed`insert into context_builder_runs (user_id, mode, status) values (${A}, 'full', 'running')`;

const stored = async (table: string, user: string) => Number((await seed.unsafe(`select count(*)::int as n from ${table} where user_id = '${user}'`))[0]!.n);

describe("newsletter settings", () => {
  test("B sees none of A's feeds or rules and cannot change or remove them", async () => {
    expect((await newsletters.listFeeds(A)).map((f) => f.sourceName)).toEqual(["Digest"]);
    expect(await newsletters.listFeeds(B)).toEqual([]);
    expect(await newsletters.listSenderRules(B)).toEqual([]);

    await expect(newsletters.updateFeed(B, "Digest", "Hijacked", "https://example.com/b")).rejects.toThrow("Feed no longer exists");
    await newsletters.deleteFeed(B, "Digest");
    const [rule] = await newsletters.listSenderRules(A);
    await expect(newsletters.updateSenderRule(B, rule!.id, "domain", "evil.example.com", "")).rejects.toThrow("no longer exists");
    await newsletters.deleteSenderRule(B, rule!.id);
    expect(await stored("rss_feeds", A)).toBe(1);
    expect(await stored("newsletter_sender_rules", A)).toBe(1);
    expect((await newsletters.listFeeds(A))[0]!.url).toBe("https://example.com/a");
  });

  test("the same source name and rule are independent per account", async () => {
    const feed = await newsletters.createFeed(B, "Digest", "https://example.com/b");
    expect(feed.url).toBe("https://example.com/b");
    await newsletters.createSenderRule(B, "domain", "news.example.com", "Digest");
    expect((await newsletters.listFeeds(A))[0]!.url).toBe("https://example.com/a");
    expect(await stored("rss_feeds", B)).toBe(1);
    await newsletters.deleteFeed(B, "Digest");
    const [rule] = await newsletters.listSenderRules(B);
    await newsletters.deleteSenderRule(B, rule!.id);
    expect(await stored("rss_feeds", A)).toBe(1);
    expect(await stored("newsletter_sender_rules", A)).toBe(1);
  });
});

describe("sources", () => {
  test("toggling and deleting a source touches only the caller's rows", async () => {
    await sources.setSourceActive(B, "Digest", false, "noisy");
    expect(await seed`select user_id, is_active from source_quality where source_name = 'Digest' order by user_id`)
      .toEqual([{ user_id: A, is_active: true }, { user_id: B, is_active: false }]);

    await sources.deleteSource(B, "Digest");
    expect(await stored("source_quality", B)).toBe(0);
    expect(await stored("source_quality", A)).toBe(1);
    expect(await stored("source_daily_scores", A)).toBe(1);
    expect(await stored("rss_feeds", A)).toBe(1);
    expect(await stored("newsletter_sender_rules", A)).toBe(1);
  });

  test("daily scores are the caller's own, for one source or all of them", async () => {
    expect((await scores.recentDailyScores(A)).map((s) => s.sourceName)).toEqual(["Digest"]);
    expect((await scores.recentDailyScores(A, "Digest")).map((s) => s.itemsReceived)).toEqual([3]);
    expect(await scores.recentDailyScores(B)).toEqual([]);
    expect(await scores.recentDailyScores(B, "Digest")).toEqual([]);
  });

  test("the pages list only the caller's sources and 404 a source only another account has", async () => {
    const list = await route("sources/+page.server");
    const detail = await route("sources/[name]/+page.server");
    expect((await list.load({ locals: asUser(A) }) as any).sources.map((s: any) => s.sourceName)).toEqual(["Digest"]);
    expect((await list.load({ locals: asUser(B) }) as any).sources).toEqual([]);
    expect((await detail.load({ params: { name: "Digest" }, locals: asUser(A) }) as any).deliveries).toHaveLength(1);
    await expect(detail.load({ params: { name: "Digest" }, locals: asUser(B) })).rejects.toMatchObject({ status: 404 });
    const asB = makeEvent({ body: new URLSearchParams({ isActive: "" }), params: { name: "Digest" }, session: asUser(B).session });
    expect(await detail.actions.delete(asB as any)).toMatchObject({ ok: true });
    expect(await stored("source_quality", A)).toBe(1);
    expect(await stored("rss_feeds", A)).toBe(1);
  });
});

describe("chat", () => {
  test("B cannot rename or delete A's conversation, and the page shows only the caller's", async () => {
    await expect(chat.renameConversation(B, chatA!.id, "Taken over")).rejects.toThrow("not found");
    await chat.deleteConversation(B, chatA!.id);
    expect(await seed`select title from chat_conversations where id = ${chatA!.id}`).toEqual([{ title: "Chat of A" }]);
    expect(await stored("chat_messages", A)).toBe(1);

    const page = await route("chat/+page.server");
    const own = await page.load({ url: new URL(`https://example.test/chat?c=${chatA!.id}`), locals: asUser(A) }) as any;
    expect(own.conversations.map((c: any) => c.title)).toEqual(["Chat of A"]);
    expect(own.messages.map((m: any) => m.content)).toEqual(["CHAT-A-MESSAGE"]);
    const other = await page.load({ url: new URL(`https://example.test/chat?c=${chatA!.id}`), locals: asUser(B) }) as any;
    expect(other.conversations).toEqual([]);
    expect(other.messages).toEqual([]);
  });

  test("the owner renames and deletes their own", async () => {
    const [mine] = await seed`insert into chat_conversations (user_id, title) values (${B}, 'Mine') returning id`;
    await chat.renameConversation(B, mine!.id, "Renamed");
    expect(await seed`select title from chat_conversations where id = ${mine!.id}`).toEqual([{ title: "Renamed" }]);
    await chat.deleteConversation(B, mine!.id);
    expect(await seed`select id from chat_conversations where id = ${mine!.id}`).toEqual([]);
  });
});

describe("triage, search and extraction reads", () => {
  test("triage lists the caller's deliveries and drops only", async () => {
    const own = await triage.loadTriage(A, day);
    expect(own.items.map((i) => i.subject)).toEqual(expect.arrayContaining(["Hello A", "Dropped A"]));
    const other = await triage.loadTriage(B, day);
    expect(other.items).toEqual([]);
    expect(other.summary.ingested).toBe(0);
  });

  test("search finds the caller's reports, items and notes and nothing of another account", async () => {
    expect((await searchStore.search(A, "quokka")).map((h) => h.kind).sort()).toEqual(["extraction", "note", "report"]);
    expect(await searchStore.search(B, "quokka")).toEqual([]);
  });

  test("extractions, ratings and raw bodies are per account", async () => {
    expect(await tenantExtractions.loadTenantExtractions(B, [extA!.id])).toEqual([]);
    expect((await tenantExtractions.loadTenantExtractions(A, [extA!.id]))[0]).toMatchObject({ rating: "explicit_plus", sender: "sender@example.test" });
    expect(await tenantExtractions.loadTenantRawContent(B, extA!.id)).toBeNull();
    expect(await tenantExtractions.rateTenantExtraction(B, extA!.id, "-1")).toBeNull();
    expect(await seed`select event_type from feedback_events where extraction_id = ${extA!.id}`).toEqual([{ event_type: "explicit_plus" }]);
  });

  test("the extraction endpoints answer B with 404 or an empty list", async () => {
    const list = (await route("api/extractions/+server")).GET;
    const raw = (await route("api/extractions/[id]/raw/+server")).GET;
    const feedback = (await route("api/feedback/+server")).POST;
    const get = (path: string, user: string) => makeEvent({ method: "GET", path, session: asUser(user).session });
    expect((await (await list(get(`/?ids=${extA!.id}`, B) as any)).json()).items).toEqual([]);
    expect((await list(get(`/?ids=${extA!.id}`, A) as any).then((r: Response) => r.json())).items).toHaveLength(1);
    expect((await raw({ ...get("/", B), params: { id: extA!.id } } as any)).status).toBe(404);
    expect(await (await raw({ ...get("/", A), params: { id: extA!.id } } as any)).json()).toEqual({ rawContent: "Subject: Hello A\nFrom: sender@example.test\n\nSECRET-A-BODY" });
    const rate = (user: string) => feedback(makeEvent({ json: { extraction_id: extA!.id, signal: "-1" }, session: asUser(user).session }) as any);
    expect((await rate(B)).status).toBe(404);
    expect((await rate(A)).status).toBe(200);
    await seed`update feedback_events set event_type = 'explicit_plus', signal_value = 1 where extraction_id = ${extA!.id}`;
  });

  test("the rating actions on the report pages are scoped the same way", async () => {
    const report = await route("[date]/+page.server");
    const detail = await route("[date]/detail/[ids]/+page.server");
    for (const page of [report, detail]) {
      const rate = (user: string) => page.actions.rate(makeEvent({ body: new URLSearchParams({ extraction_id: extA!.id, signal: "-1" }), params: {}, session: asUser(user).session }) as any);
      expect(await rate(B)).toMatchObject({ status: 404 });
      expect(await seed`select event_type from feedback_events where extraction_id = ${extA!.id}`).toEqual([{ event_type: "explicit_plus" }]);
    }
  });
});

describe("runs, badges and pipeline status", () => {
  test("B has no runs and cannot open A's run; A sees it", async () => {
    expect((await runsStore.loadRuns(A)).map((r) => [r.id, r.unreviewed])).toEqual([[runA!.id, true]]);
    expect(await runsStore.loadRuns(B)).toEqual([]);
    expect(await runsStore.loadRun(B, runA!.id)).toBeNull();
    expect((await runsStore.loadRun(A, runA!.id))?.status).toBe("failed");

    const list = await route("runs/+page.server");
    const one = await route("runs/[id]/+page.server");
    expect((await list.load({ locals: asUser(B) }) as any).runs).toEqual([]);
    await expect(one.load({ params: { id: runA!.id }, locals: asUser(B) })).rejects.toMatchObject({ status: 404 });
    expect((await one.load({ params: { id: runA!.id }, locals: asUser(A) }) as any).run.id).toBe(runA!.id);
  });

  test("badge counts and pipeline status are the caller's own", async () => {
    const badges = (await route("api/nav-badges/+server")).GET;
    const status = (await route("api/pipeline/status/+server")).GET;
    const count = async (user: string) => (await (await badges(makeEvent({ method: "GET", session: asUser(user).session }) as any)).json()).navBadges;
    expect(await count(A)).toEqual({ "/": 1, "/questions": 1, "/runs": 1, "/skills": 1 });
    expect(await count(B)).toEqual({ "/": 0, "/questions": 0, "/runs": 0, "/skills": 0 });
    const poll = async (user: string) => (await status(makeEvent({ method: "GET", path: `/?date=${day}`, session: asUser(user).session }) as any)).json();
    expect(await poll(A)).toMatchObject({ hasReport: true, run: { status: "failed" } });
    expect(await poll(B)).toEqual({ hasReport: false, run: null });
  });
});

describe("questions, skills, topics and the context builder", () => {
  test("the queue, the closed list and the skill pages show only the caller's rows", async () => {
    const open = await route("questions/+page.server");
    const closed = await route("questions/closed/+page.server");
    const skills = await route("skills/+page.server");
    const executions = await route("skills/executions/+page.server");
    expect((await open.load({ locals: asUser(A) }) as any).open.map((q: any) => q.question)).toEqual(["Open question of A"]);
    expect((await open.load({ locals: asUser(B) }) as any).open).toEqual([]);
    expect((await closed.load({ locals: asUser(A) }) as any).closed.map((q: any) => q.question)).toEqual(["Closed question of A"]);
    expect((await closed.load({ locals: asUser(B) }) as any).closed).toEqual([]);
    expect((await executions.load({ locals: asUser(A) }) as any).executions).toHaveLength(1);
    expect((await executions.load({ locals: asUser(B) }) as any).executions).toEqual([]);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error("bridge down"); }) as unknown as typeof fetch;
    try {
      expect((await skills.load({ locals: asUser(A) }) as any).pending).toHaveLength(1);
      expect((await skills.load({ locals: asUser(B) }) as any).pending).toEqual([]);
    } finally { globalThis.fetch = realFetch; }
  });

  test("B cannot change A's topic", async () => {
    const topics = await route("topics/+page.server");
    const set = (user: string, status: string) => topics.actions.setStatus(makeEvent({ body: new URLSearchParams({ id: topicA!.id, status }), session: asUser(user).session }) as any);
    await set(B, "archived");
    expect(await seed`select status from active_topics where id = ${topicA!.id}`).toEqual([{ status: "active" }]);
    await set(A, "resolved");
    expect(await seed`select status from active_topics where id = ${topicA!.id}`).toEqual([{ status: "resolved" }]);
  });

  test("the context builder reports only the caller's own run", async () => {
    expect((await contextBuilder.getStatus(A)).dbRun).toMatchObject({ mode: "full", status: "running" });
    expect((await contextBuilder.getStatus(A)).running).toBe(true);
    expect((await contextBuilder.getStatus(B)).dbRun).toBeNull();
  });
});

test("a request without an account is refused before any query", async () => {
  const badges = (await route("api/nav-badges/+server")).GET;
  await expect(Promise.resolve().then(() => badges(makeEvent({ method: "GET" }) as any))).rejects.toMatchObject({ status: 401 });
});
