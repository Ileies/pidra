// Actual scoped gate/notes persistence; every record is synthetic and no provider is configured.
import { afterAll, expect, test } from "bun:test";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";
import { requireTenantId } from "../src/db/tenant-id";
import { createTenantAppRole } from "./fixtures/tenant-app-role";

const fixture = await createLegacyDatabase(process.env.PIDRA_TEST_DATABASE_URL ?? "");
afterAll(fixture.close);
const sql = fixture.sql;
const a = requireTenantId(crypto.randomUUID());
const b = requireTenantId(crypto.randomUUID());
const owner = { id: a, email: "private-gate-owner@example.invalid" };
const migrations = await readMigrations();
const sessionRoles = await makeFixtureSessionRoles(sql);
await runMigrations(sql, migrations);
await sql`INSERT INTO users (id,email,email_verified_at,role) VALUES (${a},${owner.email},now(),'admin')`;
await runMigrations(sql, migrations, { through: 8, owner, enforce: true, sessionRoles });
await sql`INSERT INTO users (id,email) VALUES (${b},'private-gate-second@example.invalid')`;

const role = await createTenantAppRole(fixture, {
  raw_items: ["SELECT"], extractions: ["SELECT"], source_quality: ["SELECT"],
  contacts: ["SELECT"], notes: ["SELECT"], note_loads: ["INSERT"],
});
await sql.unsafe(`GRANT UPDATE (effective_relevance,gate_passed,gate_reason,gate_detail,synthesis_order,synthesis_handoff)
  ON public.extractions TO "${role.role}"`);
process.env.DATABASE_URL = role.url;

const { loadTenantPrivateContext } = await import("../src/pipeline/tenant-private-context");
const date = "2042-04-02";

async function item(user: string, source: string, sourceType: string, score: number, json: object, rawDate = date) {
  const [raw] = await sql`INSERT INTO raw_items(user_id,run_date,source_type,source_name)
    VALUES (${user},${rawDate},${sourceType},${source}) RETURNING id`;
  const [extraction] = await sql`INSERT INTO extractions (user_id,raw_item_id,run_date,extracted_json,relevance_score)
    VALUES (${user},${raw.id},${date},${json}::jsonb,${score}) RETURNING id`;
  return extraction.id as string;
}

test("the real gate ranks own private rows without foreign, muted, old-date or desk corroboration", async () => {
  await sql`INSERT INTO source_quality(user_id,source_name,trust_score,is_active) VALUES
    (${a},'weak source',1.2,true),(${b},'weak source',2.0,true),(${a},'muted',1,false)`;
  const top = new Set(await Promise.all(Array.from({ length: 30 }, (_, i) =>
    item(a, "strong", "newsletter", 4, { headline: `top marker ${i}` }),
  )));
  const overflow = await item(a, "strong", "newsletter", 3, { headline: "overflow marker" });
  const weak = await item(a, "weak source", "newsletter", 2, { headline: "weak marker", entities: ["Shared-name"] });
  const personal = await item(a, "mail", "personal_email", 3, { type: "personal", email_category: "personal_important" });
  const muted = await item(a, "muted", "newsletter", 5, { headline: "muted", entities: ["Shared-name"] });
  const web = await item(a, "world", "web_news", 5, { headline: "public desk", entities: ["Shared-name"] });
  const otherDate = await item(a, "tomorrow", "newsletter", 5, { headline: "wrong date", entities: ["Shared-name"] }, "2042-04-03");
  const otherOwner = await item(b, "weak source", "newsletter", 2, { headline: "other owner", entities: ["Shared-name"] });
  await sql`INSERT INTO notes(user_id,scope,content,applies_to) VALUES
    (${a},'intel','matched in first 30','{"keywords":["top marker"]}'::jsonb),
    (${a},'intel','not in sent capacity','{"keywords":["overflow marker"]}'::jsonb),
    (${a},'personal','personal note',null),
    (${b},'intel','second account note',null)`;
  await sql`INSERT INTO contacts(user_id,identifier,name,removed_at) VALUES
    (${a},'same@example.invalid','first contact',null),(${b},'same@example.invalid','second contact',null),
    (${a},'removed@example.invalid','removed',now())`;

  const ctx = await loadTenantPrivateContext(a, date);
  expect(ctx.newsletterItems.slice(0, 30).map((entry) => entry.extraction.id)).toEqual([...top].sort());
  expect(ctx.newsletterItems[30]?.extraction.id).toBe(overflow);
  expect(ctx.highRelevanceCount).toBe(31);
  expect(ctx.volumeSignal).toBe("heavy");
  expect(ctx.personalItems.map((entry) => entry.extraction.id)).toEqual([personal]);
  expect(ctx.notesIntel.map((note) => note.content)).toEqual(["matched in first 30"]);
  expect(ctx.notesPersonal.map((note) => note.content)).toEqual(["personal note"]);
  expect(ctx.knownContacts.map((contact) => contact.name)).toEqual(["first contact"]);
  for (const hidden of [web, otherDate, otherOwner]) expect(ctx.consideredIds).not.toContain(hidden);
  expect(ctx.consideredIds).toContain(weak);
  expect(ctx.consideredIds).toContain(muted);
  expect(ctx.newsItems).toEqual([]);
  expect(ctx.calendarItems).toEqual([]);
  expect(ctx.todoItems).toEqual([]);
  expect(ctx.webSearchResults).toEqual([]);

  const [weight] = await sql`SELECT gate_detail->>'sourceCount' AS corroboration,
    gate_detail->>'trustScore' AS trust, effective_relevance AS score, gate_reason FROM extractions WHERE id=${weak}`;
  expect(weight.corroboration).toBe("1");
  expect(Number(weight.trust)).toBeCloseTo(1.2);
  expect(weight.score).toBeCloseTo(2.4);
  expect(weight.gate_reason).toBe("below_threshold");
  const [over] = await sql`SELECT synthesis_order,synthesis_handoff,included_in_report FROM extractions WHERE id=${overflow}`;
  expect(over).toEqual({ synthesis_order: 31, synthesis_handoff: "outside_synthesis_capacity", included_in_report: false });
  const hiddenRows = await sql`SELECT gate_passed FROM extractions WHERE id=ANY(${sql.array([muted, web, otherDate, otherOwner], "uuid")})`;
  expect(hiddenRows).toHaveLength(4);
  expect(hiddenRows.every((row) => row.gate_passed === null)).toBe(true);
  const notes = await sql`SELECT n.content,l.step FROM note_loads l JOIN notes n ON n.id=l.note_id AND n.user_id=l.user_id ORDER BY l.step`;
  expect([...notes]).toEqual([
    { content: "matched in first 30", step: "section1" }, { content: "personal note", step: "section2" },
  ]);
  const second = await loadTenantPrivateContext(b, date);
  expect(second.newsletterItems.map(({ extraction }) => extraction.id)).toEqual([otherOwner]);
  expect(second.notesIntel.map((note) => note.content)).toEqual(["second account note"]);
  expect(second.knownContacts.map((contact) => contact.name)).toEqual(["second contact"]);
});
