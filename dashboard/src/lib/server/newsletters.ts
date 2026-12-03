import { isIP } from "node:net";
import { userQuery } from "#lib/server/postgres.js";
import type { TenantId } from "$pipeline/db/tenant-id";

// Writer for `rss_feeds` and `newsletter_sender_rules` (`/settings/newsletters[/rules]`, online-only);
// the pipeline reads both on its next run.
export class NewsletterSettingsError extends Error {}

export interface FeedRow {
  sourceName: string;
  url: string;
  lastError: string | null;
  lastErrorAt: Date | null;
  lastSuccessAt: Date | null;
}

export interface SenderRuleRow {
  id: string;
  matchKind: "domain" | "address";
  pattern: string;
  sourceName: string;
}

function sourceName(value: string): string {
  const name = value.trim();
  if (!name || name.length > 120) throw new NewsletterSettingsError("Enter a source name (120 characters or fewer).");
  return name;
}

function feedUrl(value: string): string {
  let parsed: URL;
  try { parsed = new URL(value.trim()); }
  catch { throw new NewsletterSettingsError("Enter a valid HTTPS feed URL."); }
  // `localhost.` is the same host as `localhost`, and the URL parser keeps the trailing dot.
  const host = parsed.hostname.replace(/\.+$/, "");
  if (parsed.protocol !== "https:" || parsed.username || parsed.password ||
      !host.includes(".") || isIP(host) ||
      /(^|\.)(localhost|local|internal)$/.test(host)) {
    throw new NewsletterSettingsError("Use a public HTTPS feed URL without credentials.");
  }
  return parsed.href;
}

function senderRule(kind: string, value: string, source: string) {
  if (kind !== "domain" && kind !== "address") throw new NewsletterSettingsError("Choose domain or exact address.");
  const pattern = value.trim().toLowerCase();
  const valid = kind === "address"
    ? /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(pattern)
    : /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(pattern);
  if (!valid || pattern.length > 255) throw new NewsletterSettingsError("Enter a valid sender domain or email address.");
  const name = source.trim();
  if (name.length > 120 || (kind === "address" && !name)) {
    throw new NewsletterSettingsError("An exact address needs a source name (120 characters or fewer).");
  }
  return { kind, pattern, name };
}

export async function listFeeds(user: TenantId): Promise<FeedRow[]> {
  return userQuery(user)<FeedRow>`SELECT source_name AS "sourceName", url, last_error AS "lastError",
    last_error_at AS "lastErrorAt", last_success_at AS "lastSuccessAt"
    FROM public.rss_feeds WHERE user_id = ${user} ORDER BY source_name`;
}

export async function listSenderRules(user: TenantId): Promise<SenderRuleRow[]> {
  return userQuery(user)<SenderRuleRow>`SELECT id::text, match_kind AS "matchKind", pattern,
    source_name AS "sourceName" FROM public.newsletter_sender_rules WHERE user_id = ${user}
    ORDER BY match_kind, pattern`;
}

export async function createFeed(user: TenantId, name: string, url: string): Promise<FeedRow> {
  const rows = await userQuery(user)<FeedRow>`INSERT INTO public.rss_feeds (user_id, source_name, url)
    VALUES (${user}, ${sourceName(name)}, ${feedUrl(url)}) ON CONFLICT (user_id, source_name) DO NOTHING
    RETURNING source_name AS "sourceName", url, last_error AS "lastError",
    last_error_at AS "lastErrorAt", last_success_at AS "lastSuccessAt"`;
  if (!rows.length) throw new NewsletterSettingsError("That source already has an RSS feed.");
  return rows[0];
}

export async function updateFeed(user: TenantId, oldName: string, name: string, url: string): Promise<void> {
  const rows = await userQuery(user)`UPDATE public.rss_feeds SET source_name = ${sourceName(name)}, url = ${feedUrl(url)},
    last_error = NULL, last_error_at = NULL, last_success_at = NULL
    WHERE user_id = ${user} AND source_name = ${oldName} RETURNING source_name`;
  if (!rows.length) throw new NewsletterSettingsError("Feed no longer exists. Reload the page.");
}

export async function deleteFeed(user: TenantId, name: string): Promise<void> {
  await userQuery(user)`DELETE FROM public.rss_feeds WHERE user_id = ${user} AND source_name = ${name}`;
}

export async function createSenderRule(user: TenantId, kind: string, pattern: string, name: string): Promise<void> {
  const rule = senderRule(kind, pattern, name);
  const rows = await userQuery(user)`INSERT INTO public.newsletter_sender_rules (user_id, match_kind, pattern, source_name)
    VALUES (${user}, ${rule.kind}, ${rule.pattern}, ${rule.name})
    ON CONFLICT (user_id, match_kind, pattern) DO NOTHING RETURNING id`;
  if (!rows.length) throw new NewsletterSettingsError("That sender rule already exists.");
}

export async function updateSenderRule(user: TenantId, id: string, kind: string, pattern: string, name: string): Promise<void> {
  const rule = senderRule(kind, pattern, name);
  const rows = await userQuery(user)`UPDATE public.newsletter_sender_rules SET match_kind = ${rule.kind},
    pattern = ${rule.pattern}, source_name = ${rule.name} WHERE user_id = ${user} AND id = ${id} RETURNING id`;
  if (!rows.length) throw new NewsletterSettingsError("Sender rule no longer exists. Reload the page.");
}

export async function deleteSenderRule(user: TenantId, id: string): Promise<void> {
  await userQuery(user)`DELETE FROM public.newsletter_sender_rules WHERE user_id = ${user} AND id = ${id}`;
}
