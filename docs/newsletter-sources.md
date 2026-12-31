# Newsletter sources

The 32 newsletters curated for the daily pipeline, with the tier and rationale behind each pick. This is the curation record, not the live configuration: the live sender rules and RSS feeds are rows in `newsletter_sender_rules` and `rss_feeds`, edited at `/settings/newsletters` and loaded by `src/config/newsletter-sources.ts` and `src/config/rss-feeds.ts`. They were seeded from this list. The list was cut from 50 candidates; the 18 removed were redundant, in a format that parses badly, or low in signal per token.

Tiers: **S** essential daily reads, **A** high value, **B** niche but earns its place, **C** narrow but frontier-relevant.

## How a mail becomes a newsletter

It is decided per message, not per mailbox: news in a personal or work mailbox counts as much as anywhere else. What a mailbox is used for (`email_accounts.kind`: `personal` default, `work`, `news`, `spam`; `src/config/mailbox-kinds.ts`) is picked on `/settings/email-accounts`.

A sender rule is an exact address, else the longest matching domain, so a specific publication beats a generic parent such as `substack.com`. A newsletter is named by its rule, else the sender's display name, else its domain. List headers are `List-Unsubscribe`, `List-Id` or `Precedence: bulk|list` (`isBulkMail`).

**At ingest** (`classifyEmail`, `src/ingest/sources.ts`):

- A `news` mailbox trusts a sender rule **or** list headers, so a newly subscribed newsletter needs no rule.
- Every other kind needs a rule **and** list headers: invoices and alerts carry list headers too, and a ruled publication also sends receipts.
- Everything else is personal mail and goes to the Phase 2 classifier.

**In Phase 2** (`newsletterSourceOf`, `src/pipeline/phase2-core.ts`) the classifier answers `is_publication` separately from `email_category`. A mail becomes a newsletter only if all of these hold:

- It is not `personal_important` and not urgent (`critical`/`high`).
- Either the sender has a rule, or `is_publication` is true with no `action_required`, no addressed type (invoice, invitation, reply needed, personal, legal) and a mailbox that is not `spam`.
- The source is not muted and has no RSS feed.
- The newsletter extraction finds at least one claim that is not a teaser.

Then `raw_items.source_type` and `source_name` are rewritten in the same transaction as the claims. Otherwise it stays the mail it was. The guards exist because the classifier mistakes promotions and club notices for news and changes its mind between runs. A newsletter recognised in Phase 2 gets no unsubscribe link, which is looked up only at ingest.

On a day with more than 50 new mails, a newsletter whose sender has a rule is still always read in full; other mails may be judged by title or first lines first (`docs/operations.md`, "Error handling model", "Too many mails").

A newsletter recognised at ingest whose source also has an RSS feed is dropped from the mail path (`covered_by_rss`), since the feed content is cleaner.

## Sources

| # | Tier | Name | Domain | Cadence | Why it's here |
|---|---|---|---|---|---|
| 1 | S | Astral Codex Ten | Philosophy/AI | Weekly | Best available philosophy and rationality writing |
| 2 | S | The Intrinsic Perspective | Neuroscience/Philosophy | Weekly | Academic depth, contrarian within the field |
| 3 | S | Exponential View | AI + Geopolitics | Weekly | Rare cross-domain synthesis of AI, economics, geopolitics and energy |
| 4 | S | Import AI | AI Research | Weekly | Technically honest: papers, capabilities, safety, policy |
| 5 | S | The Diff | Finance + Tech | 5x/week | Dense 1,500-word analytical essays |
| 6 | S | Not Boring | Startups | Mon + Thu | Long startup strategy deep-dives |
| 7 | S | Money Stuff | Finance | Daily | Best financial writing active |
| 8 | S | Sinocism | China | 4x/week | Gold-standard China newsletter |
| 9 | A | The Generalist | Startups | Weekly | Company and sector analyses at investment-research quality |
| 10 | A | Farnam Street Brain Food | Mental Models | Weekly | Mental models and decision frameworks |
| 11 | A | Works in Progress | Science/Progress | Irregular | Long-form essays on science and progress |
| 12 | A | Experimental History | Psychology | Irregular | Empirical psychology that challenges consensus with data |
| 13 | A | Noahpinion | Economics | 3x/week | Heterodox economics, strong on Asia and industrial policy |
| 14 | A | China Brief | China | Weekly | Digest from a different angle than Sinocism |
| 15 | A | TLDR AI | AI | Daily | Best-structured daily AI newsletter for parsing |
| 16 | A | MIT Technology Review | Science/Tech | Daily | Credentialed journalism on BCI, AI and medicine without hype |
| 17 | A | Benedict Evans | Tech Strategy | Weekly | Frameworks for tech displacement cycles |
| 18 | A | SemiAnalysis | AI Infrastructure | Irregular | Deepest AI hardware and semiconductor economics |
| 19 | A | Term Sheet | VC | Daily | Best sourcing in venture and M&A news |
| 20 | A | ChinaTalk | China + Tech | Irregular | Chinese AI labs, chip policy, US-China decoupling; fills a gap Sinocism and China Brief leave |
| 21 | A | Hacker Newsletter | Dev | Weekly | Curated best of Hacker News |
| 22 | A | Quanta Magazine | Science | Weekly | Elite math, physics and biology journalism that does not simplify |
| 23 | A | FoundMyFitness | Longevity | Irregular | Science-first longevity research, no biohacking hype |
| 24 | B | PESTLE and MORTAR | Geopolitics | Weekly | Geopolitical risk across China, semiconductors and AI policy |
| 25 | B | What's on Weibo | China Social | Irregular | Chinese internet culture in English |
| 26 | B | Interconnected | China + Tech | Irregular | US-China tech intersection |
| 27 | B | War on the Rocks | Security/FP | Daily | Defense and foreign policy by former practitioners |
| 28 | B | Palladium Magazine | Political Philosophy | Irregular | Governance and civilizational futures |
| 29 | B | Following the Yuan | China Business | Irregular | China consumer market and business |
| 30 | B | Console.dev | Dev Tools | Weekly | Curated developer tools and open-source projects |
| 31 | B | Bytes.dev | JavaScript | Weekly | JS ecosystem, close to the SvelteKit stack |
| 32 | C | NeuroNews International | Neuroscience/BCI | Weekly | Clinical neuroscience and BCI trials |

## Publisher terms

Read 2026-12-31 for the question whether a paid product may summarize these sources (`docs/plans/MULTI_USER_PLAN.md` section 9.5). Not a legal opinion. Numbers are those of the table above.

| Finding | Sources |
|---|---|
| Own terms forbid commercial use; all of these also ban automated collection | 7 Money Stuff, 8 Sinocism, 14 China Brief, 16 MIT Technology Review, 19 Term Sheet, 22 Quanta Magazine, 27 War on the Rocks. 14, 16 and 27 also have an AI clause; those of 14 and 27 (both updated autumn 2026) bar feeding their content to a system that summarizes it |
| Substack-hosted, no own terms found. Substack's terms (2026-10-06) forbid copying, modifying, selling or commercializing content without the owner's prior consent, and scraping; they say nothing about RSS or a reader's use of AI. So the author's consent is needed | 1, 2, 3, 4, 6, 9, 11, 12, 13, 18, 20, 24 (host presumed), 29 |
| Permits with conditions: use by humans and AI to evaluate tools, also commercially, with citation; anything else by permission | 30 Console.dev |
| No clause found. Silence is not permission: copyright still applies | 5 The Diff, 10 Farnam Street, 15 TLDR AI, 17 Benedict Evans, 21 Hacker Newsletter, 25 What's on Weibo, 26 Interconnected, 28 Palladium |
| Not readable or not clear | 31 Bytes.dev (the owner's general terms at fireship.dev/terms say nothing about content use), 23 FoundMyFitness and 32 NeuroNews International (both refuse automated reading) |

No source except Console.dev clearly allows a paid product to summarize it. In the EU the text and data mining exception (Article 4 of the DSM Directive) and its opt-outs may matter, and a case about it (C-250/25) is pending at the Court of Justice: a question for the lawyer.
