import { boolean, check, foreignKey, index, integer, pgTable, primaryKey, text, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createdAt, dateStr, jsonb, pk, timestamptz, updatedAt } from "./columns";
import { ownerId, scopedOwnerId } from "./tenancy";
import type { MailboxKind } from "../../config/mailbox-kinds";
import type { PackageId } from "../../usage/packages";

/** Legacy overrides are owner-private. New accounts' neutral defaults do not come from these rows. */
export const promptVersions = pgTable("prompt_versions", {
  userId: ownerId(),
  id: pk(),
  version: integer("version").notNull(),
  section: text("section").notNull(), // one of PROMPT_SECTIONS in src/ai/active-prompts.ts
  promptText: text("prompt_text").notNull(),
  active: boolean("active").default(false),
  changeSummary: text("change_summary"),
  approvedAt: timestamptz("approved_at"),
  createdAt: createdAt(),
}, (t) => [
  index("prompt_versions_user_id_idx").on(t.userId),
  unique("prompt_versions_owner_section_version_uq").on(t.userId, t.section, t.version),
  uniqueIndex("prompt_versions_one_active").on(t.userId, t.section).where(sql`${t.active} IS TRUE`),
]);

/** Skills are code-defined; this only tracks which ones the owner turned off on /skills. No row means enabled. */
export const disabledSkills = pgTable("disabled_skills", {
  userId: ownerId(),
  skillName: text("skill_name").notNull(),
  disabledAt: timestamptz("disabled_at").default(sql`now()`),
}, (t) => [index("disabled_skills_user_id_idx").on(t.userId), primaryKey({ name: "disabled_skills_pkey", columns: [t.userId, t.skillName] })]);

/** Unused: opt-in switches of the removed `send_email` skill. Kept only because the tenancy catalog and migrations still list the table; drop it with a migration. */
export const enabledSkills = pgTable("enabled_skills", {
  userId: ownerId(),
  skillName: text("skill_name").notNull(),
  enabledAt: timestamptz("enabled_at").default(sql`now()`),
}, (t) => [index("enabled_skills_user_id_idx").on(t.userId), primaryKey({ name: "enabled_skills_pkey", columns: [t.userId, t.skillName] })]);

export const skillExecutions = pgTable("skill_executions", {
  userId: ownerId(),
  id: pk(),
  runDate: dateStr("run_date"),
  skillName: text("skill_name"),
  parameters: jsonb("parameters"),
  status: text("status"), // pending | approved | executed | rejected | failed
  result: text("result"),
  triggeredBy: text("triggered_by"), // report_section | question_gate | manual
  createdAt: createdAt(),
}, (t) => [index("skill_executions_user_id_idx").on(t.userId), unique("skill_executions_owner_id_uq").on(t.userId, t.id)]);

/** One preferences row per account, keyed by `user_id`; the legacy `id` column stays at 1. A missing row means the defaults. Languages are two-letter codes, never free text. */
export const userSettings = pgTable("user_settings", {
  userId: ownerId(),
  id: integer("id").notNull().default(1),
  /** AES-256-GCM ciphertext (`src/config/crypto.ts`); null = this account has no web search and no news. Written on /settings. */
  braveApiKey: text("brave_api_key"),
  /** Brave requests made on `brave_calls_day` (UTC). Only `src/search/account-key.ts` writes the two. */
  braveCallsDay: dateStr("brave_calls_day"),
  braveCalls: integer("brave_calls").notNull().default(0),
  /** What the account may use (`src/usage/packages.ts`). Only `setPackage` writes it, never the account itself. */
  package: text("package").$type<PackageId>().notNull().default("news"),
  /** Assistant messages sent on `agent_messages_day` (UTC). Only `src/usage/account-budget.ts` writes the two. */
  agentMessagesDay: dateStr("agent_messages_day"),
  agentMessages: integer("agent_messages").notNull().default(0),
  uiLanguage: text("ui_language").notNull().default("en"),
  contentLanguage: text("content_language").notNull().default("en"),
  /** The news home, all null while unset. Shape and input check: `src/settings/news-home.ts`. */
  homeCountry: text("home_country"),
  homeCity: text("home_city"),
  homeRegion: text("home_region"),
  alsoCountries: jsonb("also_countries").$type<string[]>(),
  updatedAt: updatedAt(),
}, (t) => [
  check("user_settings_home_country_code", sql`${t.homeCountry} ~ '^[A-Z]{2}$'`),
  check("user_settings_home_needs_country", sql`${t.homeCountry} IS NOT NULL OR (${t.homeCity} IS NULL AND ${t.homeRegion} IS NULL AND ${t.alsoCountries} IS NULL)`),
  check("user_settings_also_countries_array", sql`jsonb_typeof(${t.alsoCountries}) = 'array'`),
  check("user_settings_brave_calls_range", sql`${t.braveCalls} BETWEEN 0 AND 30`),
  check("user_settings_package_known", sql`${t.package} IN ('mail', 'news', 'pro')`),
  check("user_settings_agent_messages_range", sql`${t.agentMessages} >= 0`),
  index("user_settings_user_id_idx").on(t.userId),
  primaryKey({ name: "user_settings_pkey", columns: [t.userId] }),
  check("user_settings_ui_language_code", sql`${t.uiLanguage} ~ '^[a-z]{2}$'`),
  check("user_settings_content_language_code", sql`${t.contentLanguage} ~ '^[a-z]{2}$'`),
]);

/**
 * IMAP accounts, edited on /settings/email-accounts. A row signs in with a password (`auth_kind` password) or
 * with a provider-issued OAuth2 refresh token (google | microsoft); the check below keeps exactly one of the two
 * secrets, both AES-256-GCM ciphertext (`src/config/crypto.ts`). `oauth_error` is the provider's error code once the grant died.
 */
export const emailAccounts = pgTable("email_accounts", {
  userId: ownerId(),
  id: pk(),
  label: text("label").notNull(),
  host: text("host").notNull(),
  // Column name avoids the reserved word `user`; the TS field stays `user` to match `EmailAccount`.
  user: text("account_user").notNull(),
  password: text("password"),
  authKind: text("auth_kind").notNull().default("password"),
  oauthRefreshToken: text("oauth_refresh_token"),
  oauthError: text("oauth_error"),
  oauthErrorAt: timestamptz("oauth_error_at"),
  folder: text("folder").notNull().default("INBOX"),
  kind: text("kind").$type<MailboxKind>().notNull().default("personal"),
  customInstructions: text("custom_instructions"),
  ignore: jsonb("ignore").$type<string[]>(),
  /** Set while the mailbox is switched off: kept, but read by neither the briefing run nor the Context Builder. */
  disabledAt: timestamptz("disabled_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  index("email_accounts_user_id_idx").on(t.userId),
  unique("email_accounts_owner_id_uq").on(t.userId, t.id),
  unique("email_accounts_owner_key").on(t.userId, t.host, t.user),
  check("email_accounts_kind_ck", sql`${t.kind} IN ('personal', 'work', 'news', 'spam')`),
  check("email_accounts_auth_kind_ck", sql`${t.authKind} IN ('password', 'google', 'microsoft')`),
  check("email_accounts_credential_ck", sql`(${t.authKind} = 'password' AND ${t.password} IS NOT NULL AND ${t.oauthRefreshToken} IS NULL)
    OR (${t.authKind} <> 'password' AND ${t.password} IS NULL AND ${t.oauthRefreshToken} IS NOT NULL)`),
  check("email_accounts_oauth_error_ck", sql`(${t.oauthError} IS NULL AND ${t.oauthErrorAt} IS NULL)
    OR (${t.authKind} <> 'password' AND ${t.oauthError} ~ '^[a-z_]{1,64}$' AND ${t.oauthErrorAt} IS NOT NULL)`),
]);

/** Timestamp of the last successful snapshot of an exact owned mailbox, not a pipeline timestamp. */
export const imapMailboxCheckpoints = pgTable("imap_mailbox_checkpoints", {
  userId: scopedOwnerId(),
  mailboxId: uuid("mailbox_id").notNull(),
  lastSucceededAt: timestamptz("last_succeeded_at").notNull(),
}, (t) => [
  primaryKey({ name: "imap_mailbox_checkpoints_pkey", columns: [t.userId, t.mailboxId] }),
  foreignKey({
    name: "imap_mailbox_checkpoints_owner_mailbox_fk",
    columns: [t.userId, t.mailboxId],
    foreignColumns: [emailAccounts.userId, emailAccounts.id],
  }).onDelete("cascade"),
  check("imap_mailbox_checkpoints_finite_ck", sql`isfinite(${t.lastSucceededAt})`),
]);

/** Live newsletter configuration edited from `/settings/newsletters`. */
export const newsletterSenderRules = pgTable("newsletter_sender_rules", {
  userId: ownerId(),
  id: pk(),
  matchKind: text("match_kind").notNull(), // domain | address
  pattern: text("pattern").notNull(),
  sourceName: text("source_name").notNull(), // empty for generic Substack sender names
}, (t) => [index("newsletter_sender_rules_user_id_idx").on(t.userId), unique("newsletter_sender_rules_owner_key").on(t.userId, t.matchKind, t.pattern)]);

export const rssFeeds = pgTable("rss_feeds", {
  userId: ownerId(),
  sourceName: text("source_name").notNull(),
  url: text("url").notNull(),
  lastError: text("last_error"),
  lastErrorAt: timestamptz("last_error_at"),
  lastSuccessAt: timestamptz("last_success_at"),
}, (t) => [index("rss_feeds_user_id_idx").on(t.userId), primaryKey({ name: "rss_feeds_pkey", columns: [t.userId, t.sourceName] })]);
