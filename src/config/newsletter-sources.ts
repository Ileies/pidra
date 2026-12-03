import { eq } from "drizzle-orm";
import { newsletterSenderRules } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";

export interface NewsletterConfig {
  domains: Record<string, string>;
  addresses: Record<string, string>;
}

/** The account's current sender rules, read fresh per call (a new account has no inferred subscriptions). */
export async function loadNewsletterConfig(user: TenantId): Promise<NewsletterConfig> {
  const rows = await withPipelineUser(user, (tx) => tx.select({ matchKind: newsletterSenderRules.matchKind, pattern: newsletterSenderRules.pattern,
    sourceName: newsletterSenderRules.sourceName }).from(newsletterSenderRules)
    .where(eq(newsletterSenderRules.userId, user)));
  const domains: Record<string, string> = {};
  const addresses: Record<string, string> = {};
  for (const row of rows) {
    (row.matchKind === "address" ? addresses : domains)[row.pattern] = row.sourceName;
  }
  return { domains, addresses };
}
