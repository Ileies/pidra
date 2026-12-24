// What a new account sets up: the state of it, and the welcome page's one-tap starter feeds (public,
// long-lived RSS feeds; a form posts the key, `welcome/+page.server.ts` looks the feed up here).
export interface StarterFeed {
  key: string;
  name: string;
  url: string;
  about: string;
}

export const STARTER_FEEDS: readonly StarterFeed[] = [
  { key: "bbc-world", name: "BBC News: World", url: "https://feeds.bbci.co.uk/news/world/rss.xml", about: "World news headlines" },
  { key: "npr-news", name: "NPR News", url: "https://feeds.npr.org/1001/rss.xml", about: "US and world news" },
  { key: "ars-technica", name: "Ars Technica", url: "https://feeds.arstechnica.com/arstechnica/index", about: "Technology and science" },
  { key: "hacker-news", name: "Hacker News", url: "https://hnrss.org/frontpage", about: "What programmers are reading" },
  { key: "nature", name: "Nature", url: "https://www.nature.com/nature.rss", about: "Research papers and science news" },
];

/** What an account has set up so far (`onboardingState`, `GET /api/onboarding`). */
export interface Onboarding {
  /** The account saved a content language (the default alone does not count). */
  languageChosen: boolean;
  emailAccounts: number;
  feeds: number;
  /** Questions of any status: the starter set was seeded, or the pipeline already asked some. */
  questions: number;
  openQuestions: number;
  reports: number;
  /** When the first passkey was registered: the job covers an account only from then on. */
  joinedAt: string | null;
}
