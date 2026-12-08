// The welcome page's one-tap starter feeds: public, long-lived RSS feeds a new account can add
// without hunting for URLs (a form posts the key, `welcome/+page.server.ts` looks the feed up here).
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
