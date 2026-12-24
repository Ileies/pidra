import { contacts, contextCorrections, dailyReports, emailAccounts } from "../db/schema";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { and, desc, eq, gte, lte, sql as drizzleSql, type SQL } from "drizzle-orm";
import { loadLongTermContext } from "../pipeline/long-term-context";

/**
 * Read side of the context revision loop: what the assistant looks at before proposing a correction
 * (used by the read_context and read_report skills). Keyword lookup over `contacts`,
 * `context_corrections`, the reader's mailboxes (never their credentials), `daily_reports` and the harvested document (via loadLongTermContext); no
 * vector store (docs/architecture-rules.md).
 */

export interface ContextHit {
  kind: "document" | "contact" | "correction" | "mailbox";
  key: string;
  text: string;
}

const MAX_PER_KIND = 8;
const EXCERPT_CHARS = 700;

/**
 * A query is its words, not one literal phrase: "OCG Akademie" has to find a row that says
 * "Akademie der OCG". Every word must appear somewhere in the row (AND), in any order.
 */
export function tokenize(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

function escapeLike(token: string): string {
  return token.replace(/[\\%_]/g, "\\$&");
}

/** SQL for "every token appears in at least one of these columns". No tokens matches everything. */
export function matchAllTokens(columns: SQL[], tokens: string[]): SQL {
  if (tokens.length === 0) return drizzleSql`true`;
  const perToken = tokens.map((token) => {
    const like = `%${escapeLike(token)}%`;
    const anyColumn = drizzleSql.join(
      columns.map((c) => drizzleSql`lower(coalesce(${c}, '')) LIKE ${like}`),
      drizzleSql` OR `,
    );
    return drizzleSql`(${anyColumn})`;
  });
  return drizzleSql`(${drizzleSql.join(perToken, drizzleSql` AND `)})`;
}

/**
 * Document hits are returned as whole `##` subsections rather than matching lines. A correction
 * needs its `target_key` to be a heading that exists, and a bare matching line does not tell the
 * caller which heading it came from.
 */
function searchDocument(doc: string, tokens: string[], perKind: number, excerptChars: number): ContextHit[] {
  if (!doc) return [];
  const hits: ContextHit[] = [];
  let heading = "(document preamble)";

  for (const block of doc.split(/^(?=#{1,3} )/m)) {
    const first = block.split("\n", 1)[0];
    if (/^#{1,3} /.test(first)) heading = first.replace(/^#+\s*/, "").trim();
    const lowered = block.toLowerCase();
    if (!tokens.every((t) => lowered.includes(t))) continue;
    hits.push({ kind: "document", key: heading, text: block.trim().slice(0, excerptChars) });
    if (hits.length >= perKind) break;
  }
  return hits;
}

export interface SearchOptions {
  /** Most hits per kind, 1 to 50. Default 8. */
  limit?: number;
  /** Characters of each document section returned, 100 to 5000. Default 700. */
  excerptChars?: number;
  /** Also return removed contacts. Default false. */
  includeRemoved?: boolean;
}

export async function searchContext(user: TenantId, query: string, kind?: string, opts: SearchOptions = {}): Promise<ContextHit[]> {
  const raw = query.trim().toLowerCase();
  if (!raw) return [];

  const perKind = Math.min(Math.max(Math.trunc(opts.limit ?? MAX_PER_KIND), 1), 50);
  const excerptChars = Math.min(Math.max(Math.trunc(opts.excerptChars ?? EXCERPT_CHARS), 100), 5000);

  // "*" or "all" lists everything of a kind (reviewing every contact before correcting them).
  const listAll = raw === "*" || raw === "all";
  const tokens = listAll ? [] : tokenize(raw);

  const want = (k: string) => !kind || kind === "all" || kind === k;
  const hits: ContextHit[] = [];

  // A bare "all" skips the document (`documentOutline` lists its headings).
  if (want("document") && !listAll) {
    const ctx = await loadLongTermContext(user);
    // Both halves joined: the split is a daily-prompt concern.
    hits.push(...searchDocument([ctx.personalSections, ctx.intelSections].filter(Boolean).join("\n\n"), tokens, perKind, excerptChars));
  }

  if (want("contact")) {
    const rows = await withPipelineUser(user, (tx) => tx
      .select({ identifier: contacts.identifier, name: contacts.name, relationship: contacts.relationship, priority: contacts.priority, contextNotes: contacts.contextNotes, emailCount: contacts.emailCount, locked: contacts.locked, removedAt: contacts.removedAt })
      .from(contacts)
      .where(and(
        eq(contacts.userId, user),
        drizzleSql`${opts.includeRemoved ? drizzleSql`true` : drizzleSql`${contacts.removedAt} IS NULL`} AND ${matchAllTokens([drizzleSql`${contacts.identifier}`, drizzleSql`${contacts.name}`, drizzleSql`${contacts.relationship}`, drizzleSql`${contacts.contextNotes}`], tokens)}`,
      ))
      .limit(perKind));
    hits.push(...rows.map((r) => ({
      kind: "contact" as const,
      key: r.identifier,
      text: `${r.name ?? "unnamed"} - relationship=${r.relationship ?? "-"} priority=${r.priority ?? "-"} mails=${r.emailCount ?? 0}${r.contextNotes ? ` context_notes=${r.contextNotes}` : ""}${r.removedAt ? " REMOVED" : ""}${r.locked ? " locked" : ""}`,
    })));
  }

  if (want("mailbox")) {
    const rows = await withPipelineUser(user, (tx) => tx
      .select({ login: emailAccounts.user, label: emailAccounts.label, kind: emailAccounts.kind, instructions: emailAccounts.customInstructions, disabledAt: emailAccounts.disabledAt })
      .from(emailAccounts)
      .where(and(
        eq(emailAccounts.userId, user),
        matchAllTokens([drizzleSql`${emailAccounts.user}`, drizzleSql`${emailAccounts.label}`, drizzleSql`${emailAccounts.customInstructions}`], tokens),
      ))
      .limit(perKind));
    hits.push(...rows.map((r) => ({
      kind: "mailbox" as const,
      key: r.login,
      text: `the reader's own mailbox "${r.label ?? r.login}", used for: ${r.kind}${r.disabledAt ? ", switched off" : ""}${r.instructions ? `. ${r.instructions}` : ""}`,
    })));
  }

  if (want("correction")) {
    const rows = await withPipelineUser(user, (tx) => tx
      .select()
      .from(contextCorrections)
      .where(and(
        eq(contextCorrections.userId, user),
        drizzleSql`${contextCorrections.status} = 'active' AND ${matchAllTokens([drizzleSql`${contextCorrections.statement}`, drizzleSql`${contextCorrections.targetKey}`], tokens)}`,
      ))
      .orderBy(desc(contextCorrections.createdAt))
      .limit(perKind));
    hits.push(...rows.map((r) => ({
      kind: "correction" as const,
      key: `${r.id} (${r.targetKind}:${r.targetKey})`,
      text: `${r.operation}: ${r.statement}`,
    })));
  }

  return hits;
}

export interface ReportHit {
  date: string;
  excerpt: string;
}

const REPORT_EXCERPT_CHARS = 500;
const MAX_REPORT_HITS = 5;

/** Past briefings containing every word of the query, newest first, each with a window around the first hit. */
export async function searchReports(
  user: TenantId,
  query: string,
  options: { from?: string; to?: string; limit?: number } = {},
): Promise<ReportHit[]> {
  const tokens = tokenize(query);
  if (tokens.length === 0) return [];

  const conditions = [eq(dailyReports.userId, user), matchAllTokens([drizzleSql`${dailyReports.fullReport}`], tokens)];
  if (options.from) conditions.push(gte(dailyReports.reportDate, options.from));
  if (options.to) conditions.push(lte(dailyReports.reportDate, options.to));

  const rows = await withPipelineUser(user, (tx) => tx
    .select({ date: dailyReports.reportDate, text: dailyReports.fullReport })
    .from(dailyReports)
    .where(and(...conditions))
    .orderBy(desc(dailyReports.reportDate))
    .limit(options.limit ?? MAX_REPORT_HITS));

  return rows.map((r) => {
    const text = r.text ?? "";
    const at = Math.max(0, text.toLowerCase().indexOf(tokens[0]));
    const start = Math.max(0, at - REPORT_EXCERPT_CHARS / 4);
    return { date: r.date, excerpt: text.slice(start, start + REPORT_EXCERPT_CHARS).trim() };
  });
}

/** The document's heading list, so the chat can name a real `target_key` for a document correction. */
export async function documentOutline(user: TenantId): Promise<string[]> {
  const ctx = await loadLongTermContext(user);
  return [ctx.personalSections, ctx.intelSections]
    .filter(Boolean)
    .join("\n")
    .split("\n")
    .filter((l) => /^#{1,3} /.test(l))
    .map((l) => l.replace(/^#+\s*/, "").trim());
}
