/**
 * The packages an account can be on and what each includes: the one place their limits are set. Pure
 * module, shared by the dashboard and the pipeline. An id is stored in `user_settings.package`, whose
 * CHECK (migration 0023) lists the same ids. Reads and enforcement: `entitlements.ts`, `account-budget.ts`.
 */
export interface Package {
  id: PackageId | "owner";
  label: string;
  /** Model and speech spend per UTC day on what the reader starts; the briefing is never part of it. null = no cap. */
  dailyUsd: number | null;
  /** Assistant messages per UTC day, acting on an answered question included. 0 = no assistant, null = no limit. */
  agentMessages: number | null;
  /** The News section. It also needs the account's own Brave key. */
  news: boolean;
  /** Web searches outside the news desks: the assistant's, the deep dive's and Section 1's. Also needs the key. */
  webSearch: boolean;
  /** Listening to a briefing. */
  audio: boolean;
  /** Newsletters read from RSS feeds; the ones that arrive by mail are in every package. */
  rss: boolean;
}

export type PackageId = "mail" | "news" | "pro";

export const PACKAGES: Record<PackageId, Package> = {
  mail: { id: "mail", label: "Mail", dailyUsd: 0.05, agentMessages: 0, news: false, webSearch: false, audio: false, rss: false },
  news: { id: "news", label: "News", dailyUsd: 0.1, agentMessages: 10, news: true, webSearch: false, audio: false, rss: true },
  pro: { id: "pro", label: "Pro", dailyUsd: 1, agentMessages: null, news: true, webSearch: true, audio: true, rss: true },
};

/** The owner pays the bill, so nothing is limited. Never stored: the owner is recognised by id. */
export const OWNER_PACKAGE: Package = {
  id: "owner", label: "Owner", dailyUsd: null, agentMessages: null, news: true, webSearch: true, audio: true, rss: true,
};

/** What an account without a stored package is on; the same as the column default. */
export const DEFAULT_PACKAGE: PackageId = "news";

export const isPackageId = (value: unknown): value is PackageId => typeof value === "string" && Object.hasOwn(PACKAGES, value);

/** One line on what a package includes, for the settings and admin pages. */
export function describePackage(p: Package): string {
  const assistant = p.agentMessages === 0 ? "no assistant" : p.agentMessages === null ? "assistant" : `${p.agentMessages} assistant messages a day`;
  return [
    p.rss ? "mail and newsletters" : "mail, with the newsletters in it", p.news ? "news" : "no news", assistant,
    ...(p.webSearch ? ["web search"] : []), ...(p.audio ? ["audio"] : []),
    p.dailyUsd === null ? "no AI limit" : `up to $${p.dailyUsd.toFixed(2)} of AI a day besides the briefing`,
  ].join(", ");
}
