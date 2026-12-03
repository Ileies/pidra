// Account isolation of the stores converted to explicit scope (prompts, skill gate and switches, chat,
// push, trace, raw-item lookups, deepen, Context Builder writers, three skills): account B never reads
// or changes account A's rows through the converted API. Only the model, web-push and the error log are stubs.
import { describe, expect, mock, test } from "bun:test";
import { addAccount, superuserSql, useTestDatabase } from "./fixtures/database";
import { requireTenantId } from "../src/db/tenant-id";

process.env.OPENAI_API_KEY ??= "synthetic-key-for-import";
process.env.PUBLIC_VAPID_KEY = "synthetic-public";
process.env.VAPID_PRIVATE_KEY = "synthetic-private";

const sent: string[] = [];
mock.module("web-push", () => ({
  default: {
    setVapidDetails: () => {},
    sendNotification: async (sub: { endpoint: string }) => {
      sent.push(sub.endpoint);
      if (sub.endpoint.includes("retired")) throw { statusCode: 410 };
    },
  },
}));
mock.module("../src/ai/openai", () => ({
  extractJson: async () => ({ category: "rules", summary: "s", entities: [], type: "note", importance: "high" }),
  synthesize: async () => ({ text: "unused" }),
}));
mock.module("../context-builder/errors", () => ({ logError: async () => {}, loadErrors: async () => [], getErrors: () => [] }));

const database = await useTestDatabase();
// One short-lived superuser connection per statement, so none is open when the clone is dropped.
const viaSuperuser = async <T>(run: (su: ReturnType<typeof superuserSql>) => Promise<T>): Promise<T> => {
  const su = superuserSql(database);
  try { return await run(su); } finally { await su.close(); }
};
const sql = Object.assign(
  (strings: TemplateStringsArray, ...values: unknown[]) => viaSuperuser((su) => su(strings, ...values) as Promise<any>),
  { unsafe: (query: string) => viaSuperuser((su) => su.unsafe(query) as Promise<any>) },
);
const A = (await import("../src/db/owner")).ownerUserId();
const B = requireTenantId(crypto.randomUUID());
await addAccount(database, B, "second@example.test");

const owners = async (table: string) => (await sql.unsafe(`select user_id from ${table}`)).map((r: { user_id: string }) => r.user_id);

describe("prompts", () => {
  test("a version proposed and approved by A is invisible to B", async () => {
    const { createPromptVersion, approvePromptVersion, latestPromptVersion, findActivePromptRow } = await import("../src/ai/prompt-store");
    const { resolveActivePrompts } = await import("../src/ai/active-prompts");
    const row = await createPromptVersion(A, { section: "section1", promptText: "alpha prompt" });
    await approvePromptVersion(A, row.id);

    expect(await latestPromptVersion(B, "section1")).toBe(0);
    expect(await findActivePromptRow(B, "section1")).toBeNull();
    expect((await resolveActivePrompts(B)).section1.source).not.toBe("db");
    expect((await resolveActivePrompts(A)).section1.text).toBe("alpha prompt");
    await expect(approvePromptVersion(B, row.id)).rejects.toThrow("Not found");

    const own = await createPromptVersion(B, { section: "section1", promptText: "beta prompt" });
    expect(own.version).toBe(1);
    expect(await owners("prompt_versions")).toEqual(expect.arrayContaining([A, B]));
  });
});

describe("skill gate and switches", () => {
  test("switches and the audit queue are per account", async () => {
    const { setSkillEnabled, listEffectiveSkills } = await import("../src/skills/overrides");
    const { executeSkill, resolvePendingSkill } = await import("../src/skills/execute");

    await setSkillEnabled(A, "read_report", false);
    const enabledOf = async (user: typeof A) => (await listEffectiveSkills(user)).find((s) => s.name === "read_report")!.enabled;
    expect(await enabledOf(A)).toBe(false);
    expect(await enabledOf(B)).toBe(true);
    expect((await executeSkill(A, "read_report", {}, "manual")).status).toBe("rejected");

    const parked = await executeSkill(A, "propose_prompt_version", { section: "section1", prompt_text: "x".repeat(120) }, "chat");
    expect(parked.status).toBe("pending_confirmation");
    expect((await resolvePendingSkill(B, parked.executionId!, "reject")).status).toBe("unknown_skill");
    expect(await sql`select status, user_id from skill_executions where id = ${parked.executionId!}`).toEqual([{ status: "pending", user_id: A }]);
    expect((await resolvePendingSkill(A, parked.executionId!, "reject")).status).toBe("rejected");
  });
});

describe("chat", () => {
  test("B cannot read or extend A's conversation", async () => {
    const { buildHistory } = await import("../src/ai/chat/history");
    const { persistAssistantTurn } = await import("../src/ai/chat/persist");
    const [{ id }] = await sql`insert into chat_conversations (user_id, title) values (${A}, 'alpha') returning id`;
    await sql`insert into chat_messages (user_id, conversation_id, role, content) values (${A}, ${id}, 'user', 'alpha secret')`;

    expect(JSON.stringify(await buildHistory(A, id))).toContain("alpha secret");
    expect(await buildHistory(B, id)).toEqual([]);
    await expect(persistAssistantTurn(B, id, "intrusion", [], { route: "/", surface: "notes" } as never)).rejects.toThrow();
    expect(await sql`select count(*)::int as n from chat_messages`).toEqual([{ n: 1 }]);
  });
});

describe("push", () => {
  test("a notification reaches only the account's own subscriptions, and retiring one touches only its own", async () => {
    const { sendFailureNotification } = await import("../src/push");
    await sql`insert into push_subscriptions (user_id, endpoint, p256dh, auth) values
      (${A}, 'https://push.example/a-live', 'k', 'a'), (${A}, 'https://push.example/a-retired', 'k', 'a'),
      (${B}, 'https://push.example/b-live', 'k', 'a')`;
    await sendFailureNotification(A, "2026-10-05", "extract");
    expect(sent.sort()).toEqual(["https://push.example/a-live", "https://push.example/a-retired"]);
    expect((await sql`select endpoint from push_subscriptions order by endpoint`).map((r: { endpoint: string }) => r.endpoint))
      .toEqual(["https://push.example/a-live", "https://push.example/b-live"]);
  });
});

describe("raw items, deepen and the trace", () => {
  test("lookups, deepen and span writes never cross accounts", async () => {
    const { rawItemExists, existingMessageIds } = await import("../src/db");
    const { deepen } = await import("../src/ai/deepen");
    const { traceRun, span } = await import("../src/util/trace");

    const [raw] = await sql`insert into raw_items (user_id, run_date, source_type, source_name, message_id) values (${A}, '2026-10-05', 'newsletter', 'Digest', 'm-alpha') returning id`;
    const [ext] = await sql`insert into extractions (user_id, raw_item_id, run_date, extracted_json) values (${A}, ${raw.id}, '2026-10-05', '{"headline":"h"}'::jsonb) returning id`;
    expect(await rawItemExists(A, "m-alpha")).toBe(true);
    expect(await rawItemExists(B, "m-alpha")).toBe(false);
    expect([...(await existingMessageIds(A, ["m-alpha", "other"]))]).toEqual(["m-alpha"]);
    expect((await existingMessageIds(B, ["m-alpha"])).size).toBe(0);
    await expect(deepen(B, [ext.id])).rejects.toThrow("Items not found");

    const [run] = await sql`insert into pipeline_runs (user_id, run_date) values (${A}, '2026-10-05') returning id`;
    await traceRun(B, run.id, () => span("intrusion", async () => 1));
    expect(await sql`select count(*)::int as n from pipeline_run_steps`).toEqual([{ n: 0 }]);
    await traceRun(A, run.id, () => span("step", async () => 1));
    expect(await owners("pipeline_run_steps")).toEqual([A, A]);
  });
});

describe("Context Builder", () => {
  test("indexed items, runs and contacts are per account", async () => {
    const { extractNotes } = await import("../context-builder/pipeline/extract-note");
    const { createRun, getSkipSet, getResumableRun, getPriorResults, loadStoredExtractions, getTotalIndexedCount } = await import("../context-builder/run-tracking");
    const { seedContacts } = await import("../context-builder/output/db-writer");

    const runA = await createRun(A, "full");
    await extractNotes(A, [{ id: "n1", title: "t", labels: [], text: "rule" }] as never, runA, new Set());
    expect([...(await getSkipSet(A, "keep"))]).toEqual(["n1"]);
    expect((await getSkipSet(B, "keep")).size).toBe(0);
    expect(await getResumableRun(B)).toBeNull();
    expect((await getPriorResults(B, runA, "keep")).results).toEqual([]);
    expect((await loadStoredExtractions(B)).notes).toEqual([]);
    expect(await getTotalIndexedCount(B)).toBe(0);

    const profile = { email: "anna@example.com", name: "Anna", emailCount: 1, categories: [], importance: "high" as const, entities: [], lastSeen: "2026-09-01", actionCount: 0 };
    await seedContacts(A, [profile]);
    await seedContacts(B, [{ ...profile, name: "Anna B" }]);
    expect(await sql`select user_id, name from contacts order by name`).toEqual([{ user_id: A, name: "Anna" }, { user_id: B, name: "Anna B" }]);
  });
});

describe("skills", () => {
  test("read_report and set_source_active only see the calling account", async () => {
    const { getSkill } = await import("../src/skills/loader");
    const ctx = (user: typeof A) => ({ user, executionId: "x", triggeredBy: "manual", actor: "system", timeZone: "UTC" }) as never;
    await sql`insert into daily_reports (user_id, report_date, full_report, short_summary) values (${A}, '2026-10-05', 'alpha report', 'alpha summary')`;
    await sql`insert into source_quality (user_id, source_name) values (${A}, 'Digest')`;

    const read = getSkill("read_report")!;
    expect(await read.execute({ recent: 5 }, ctx(A))).toContain("alpha summary");
    expect(await read.execute({ recent: 5 }, ctx(B))).toBe("No briefings in that range.");
    expect(await read.execute({ date: "2026-10-05" }, ctx(B))).toBe("No report for 2026-10-05.");

    const toggle = getSkill("set_source_active")!;
    await expect(toggle.execute({ source_name: "Digest", active: false }, ctx(B))).rejects.toThrow("Unknown source");
    await toggle.execute({ source_name: "Digest", active: false }, ctx(A));
    expect(await sql`select user_id, is_active from source_quality`).toEqual([{ user_id: A, is_active: false }]);
  });
});
