import { eq } from "drizzle-orm";
import { db, newsletterSenderRules } from "../db";
import { withPipelineUser, type TenantTransaction } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";

export interface NewsletterConfig {
  domains: Record<string, string>;
  addresses: Record<string, string>;
}

function readRules(db: Pick<TenantTransaction, "select">, owner: TenantId | "legacy") {
  return db.select({ matchKind: newsletterSenderRules.matchKind, pattern: newsletterSenderRules.pattern,
    sourceName: newsletterSenderRules.sourceName }).from(newsletterSenderRules)
    .where(owner === "legacy" ? undefined : eq(newsletterSenderRules.userId, owner));
}

function toNewsletterConfig(rows: Awaited<ReturnType<typeof readRules>>): NewsletterConfig {
  const domains: Record<string, string> = {};
  const addresses: Record<string, string> = {};
  for (const row of rows) {
    (row.matchKind === "address" ? addresses : domains)[row.pattern] = row.sourceName;
  }
  return { domains, addresses };
}

let cached: NewsletterConfig | null = null;

/** A one-shot pipeline loads the current settings once, then uses one consistent snapshot. */
export async function loadNewsletterConfig(): Promise<NewsletterConfig> {
  if (cached) return cached;
  cached = toNewsletterConfig(await readRules(db, "legacy"));
  return cached;
}

/** Legacy owner rules remain private; newly joined users have no inferred source subscriptions. */
export async function loadTenantNewsletterConfig(user: TenantId): Promise<NewsletterConfig> {
  return toNewsletterConfig(await withPipelineUser(user, (tx) => readRules(tx, user)));
}
