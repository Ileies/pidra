// The constraints the schema declares (CHECKs and unique keys), proven against real SQL: a bad row
// is rejected by the database itself, and the rows the code relies on as upsert keys are really unique.
import { beforeEach, describe, expect, test } from "bun:test";
import { BRIDGE_OWNER_ID, useTestDatabase } from "./fixtures/database";

const database = await useTestDatabase();

// A Bun SQL query is a lazy thenable: `rejects` hangs on it unless it runs inside a real promise.
const attempt = (run: () => PromiseLike<unknown>) => (async () => { await run(); })();

beforeEach(async () => {
  await database.sql`truncate user_settings, contacts, source_daily_scores, newsletter_sender_rules, context_builder_indexed_items cascade`;
});

describe("user_settings", () => {
  test("holds one row per owner", async () => {
    await database.sql`insert into user_settings (id) values (1)`;
    await expect(attempt(() => database.sql`insert into user_settings (id) values (2)`)).rejects.toThrow(/user_settings_pkey/);
    await expect(attempt(() => database.sql`insert into user_settings (id) values (1)`)).rejects.toThrow(/user_settings_pkey/);
  });

  test("takes two-letter lowercase language codes and nothing else", async () => {
    await database.sql`insert into user_settings (id, ui_language, content_language) values (1, 'de', 'fr')`;
    for (const bad of ["EN", "eng", "e", "", "e1", "en ", "de-CH"]) {
      await expect(attempt(() => database.sql`update user_settings set content_language = ${bad}`)).rejects.toThrow(/user_settings_content_language_code/);
      await expect(attempt(() => database.sql`update user_settings set ui_language = ${bad}`)).rejects.toThrow(/user_settings_ui_language_code/);
    }
    expect(await database.sql`select ui_language, content_language from user_settings`).toEqual([{ ui_language: "de", content_language: "fr" }]);
  });

  test("the defaults are English", async () => {
    await database.sql`insert into user_settings (id) values (1)`;
    expect(await database.sql`select ui_language, content_language from user_settings`).toEqual([{ ui_language: "en", content_language: "en" }]);
  });
});

describe("contacts", () => {
  test("an identifier has to look like an email address", async () => {
    for (const bad of ["", "anna", "anna@example", "anna.example.com", "anna@", "example.com@anna"]) {
      await expect(attempt(() => database.sql`insert into contacts (identifier) values (${bad})`)).rejects.toThrow(/contacts_identifier_email_like/);
    }
    await database.sql`insert into contacts (identifier) values ('anna@example.com')`;
    expect(await database.sql`select count(*)::int as n from contacts`).toEqual([{ n: 1 }]);
  });

  test("an identifier is unique per owner", async () => {
    await database.sql`insert into contacts (identifier) values ('anna@example.com')`;
    await expect(attempt(() => database.sql`insert into contacts (identifier) values ('anna@example.com')`)).rejects.toThrow(/contacts_owner_key/);
  });
});

describe("unique keys the upserts rely on", () => {
  test("one score per source and day", async () => {
    await database.sql`insert into source_daily_scores (source_name, run_date) values ('Daily Digest', '2026-10-05'), ('Daily Digest', '2026-10-06')`;
    await expect(attempt(() => database.sql`insert into source_daily_scores (source_name, run_date) values ('Daily Digest', '2026-10-05')`)).rejects.toThrow(/source_daily_scores_owner_key/);
  });

  test("one sender rule per match kind and pattern", async () => {
    await database.sql`insert into newsletter_sender_rules (match_kind, pattern, source_name) values ('domain', 'example.com', 'A'), ('address', 'example.com', 'B')`;
    await expect(attempt(() => database.sql`insert into newsletter_sender_rules (match_kind, pattern, source_name) values ('domain', 'example.com', 'C')`)).rejects.toThrow(/newsletter_sender_rules_owner_key/);
  });

  test("one indexed item per source and item id", async () => {
    await database.sql`insert into context_builder_indexed_items (source, item_id) values ('email', 'm1'), ('keep', 'm1')`;
    await expect(attempt(() => database.sql`insert into context_builder_indexed_items (source, item_id) values ('email', 'm1')`)).rejects.toThrow(/context_builder_indexed_items_owner_key/);
  });
});

describe("keys the migrated layout adds", () => {
  const reject = (query: () => PromiseLike<unknown>, constraint: RegExp) => expect(attempt(query)).rejects.toThrow(constraint);
  const otherOwner = async (email: string) => (await database.sql`insert into users (email) values (${email}) returning id`)[0].id as string;

  test("one report, one raw message, one mailbox and one source per owner", async () => {
    await database.sql`truncate daily_reports, raw_items, email_accounts, rss_feeds cascade`;
    await database.sql`insert into daily_reports (report_date) values ('2026-10-05')`;
    await reject(() => database.sql`insert into daily_reports (report_date) values ('2026-10-05')`, /daily_reports_owner_key/);
    await database.sql`insert into raw_items (run_date, source_type, message_id) values ('2026-10-05', 'newsletter', 'm1')`;
    await reject(() => database.sql`insert into raw_items (run_date, source_type, message_id) values ('2026-10-05', 'newsletter', 'm1')`, /raw_items_owner_key/);
    await database.sql`insert into email_accounts (label, host, account_user, password) values ('a', 'h', 'u', 'x')`;
    await reject(() => database.sql`insert into email_accounts (label, host, account_user, password) values ('b', 'h', 'u', 'x')`, /email_accounts_owner_key/);
    await database.sql`insert into rss_feeds (source_name, url) values ('s', 'https://example.test/a')`;
    await reject(() => database.sql`insert into rss_feeds (source_name, url) values ('s', 'https://example.test/b')`, /rss_feeds_pkey/);
  });

  test("a second owner may reuse every key, a second row of the same owner may not", async () => {
    await database.sql`truncate daily_reports cascade`;
    const other = await otherOwner("reuse@example.test");
    await database.sql`insert into daily_reports (report_date) values ('2026-10-05')`;
    await database.sql`insert into daily_reports (user_id, report_date) values (${other}, '2026-10-05')`;
    await reject(() => database.sql`insert into daily_reports (user_id, report_date) values (${other}, '2026-10-05')`, /daily_reports_owner_key/);
  });

  test("one running run per day and one active prompt per section", async () => {
    await database.sql`truncate pipeline_runs, prompt_versions cascade`;
    await database.sql`insert into pipeline_runs (run_date, status) values ('2026-10-05', 'running'), ('2026-10-05', 'completed'), ('2026-10-06', 'running')`;
    await reject(() => database.sql`insert into pipeline_runs (run_date, status) values ('2026-10-05', 'running')`, /pipeline_runs_one_running/);
    await database.sql`insert into prompt_versions (version, section, prompt_text, active) values (1, 's', 'x', true), (2, 's', 'x', false)`;
    await reject(() => database.sql`insert into prompt_versions (version, section, prompt_text, active) values (3, 's', 'x', true)`, /prompt_versions_one_active/);
    await reject(() => database.sql`insert into prompt_versions (version, section, prompt_text) values (2, 's', 'x')`, /prompt_versions_owner_section_version_uq/);
  });

  test("a note's source key is unique where set, and a child row cannot name another owner's parent", async () => {
    await database.sql`truncate notes, chat_conversations cascade`;
    const other = await otherOwner("parent@example.test");
    await database.sql`insert into notes (content, scope, source_key) values ('a', 'personal', 'k'), ('b', 'personal', null), ('c', 'personal', null)`;
    await reject(() => database.sql`insert into notes (content, scope, source_key) values ('d', 'personal', 'k')`, /notes_owner_source_key_uq/);
    await database.sql`insert into notes (user_id, content, scope, source_key) values (${other}, 'e', 'personal', 'k')`;
    const [conversation] = await database.sql`insert into chat_conversations (title) values ('mine') returning id`;
    await reject(() => database.sql`insert into chat_messages (user_id, conversation_id, role) values (${other}, ${conversation.id}, 'user')`, /chat_messages_conversation_id_owner_fk/);
    await database.sql`insert into chat_messages (conversation_id, role) values (${conversation.id}, 'user')`;
  });

  test("deleting a parent clears only the reference column of a SET NULL child, never the owner", async () => {
    await database.sql`truncate skill_executions, report_actions cascade`;
    const [execution] = await database.sql`insert into skill_executions (skill_name) values ('s') returning id`;
    await database.sql`insert into report_actions (run_date, kind, skill_name, parameters, preview, source_extraction_ids, skill_execution_id)
      values ('2026-10-05', 'add_todo', 's', '{}', '{}', '{}', ${execution.id})`;
    await database.sql`delete from skill_executions where id = ${execution.id}`;
    const [action] = await database.sql`select user_id, skill_execution_id from report_actions`;
    expect(action.skill_execution_id).toBeNull();
    expect(action.user_id).toBe(BRIDGE_OWNER_ID);
  });
});
