import { MAILBOX_PROMPT, type MailboxKind } from "../../config/mailbox-kinds";

export const NEWSLETTER_EXTRACTION_PROMPT = `You are a structured data extractor. Read the newsletter email below and return ONLY valid JSON. No preamble, no markdown, no explanation.

{
  "source": "newsletter name inferred from content",
  "date": "ISO date from email headers",
  "items": [
    {
      "headline": "one sentence, max 15 words",
      "topic_tags": ["tag1", "tag2"],
      "key_claim": "the specific claim or finding, 2 sentences max",
      "substance": "fact|argument|teaser",
      "entities": ["specific named persons, orgs, technologies, places, laws - never a domain label"],
      "relevance_score": "1-5, see rubric below"
    }
  ],
  "skip_reason": null
}

Rules:
- key_claim states the claim itself, never what the newsletter does: "Nvidia approved a $60bn buyback", not "The newsletter discusses Nvidia's buyback". Never describe the email or what it lacks ("no further details are provided").
- substance: "fact" when the email states what happened, with the concrete detail (who did what, a number, a date, a result); "argument" when it states a specific conclusion and the reasoning behind it; "teaser" when it only names or links a topic - a headline in a link list, a table of contents, a one-line teaser, "X examines Y" - without saying what happened or what the piece concludes. If all you can write is the headline again in other words, it is a teaser. One short sentence that does state a finding or an event ("waves travelling across the brain reorganise its activity in real time") is a fact, not a teaser. Teasers are kept for the record but never reach the briefing.
- relevance_score: use the full 1-5 range, don't default to the middle. 5 = major breakthrough or directly actionable; 4 = significant development in a priority domain, or corroborated by multiple sources; 3 = solid but incremental or narrow; 2 = tangential or a minor repeat of something already known; 1 = routine/low-signal
- Talk is not a development. Score at most 2 when the item is only someone's statement, opinion, warning or accusation, an investigation or lawsuit merely opened, a scenario of what "could" or "may" happen, a personnel move below the head of a major organisation, or a historical or abstract analysis with no new finding. Its outcome (a ruling, a fine, a launch, a number, a decision) is what scores
- entities must be specific and named, e.g. "OpenAI" or "Xi Jinping" - never a bare domain word like "AI" or "China" (that belongs in topic_tags, not entities)
- If the entire email is promotional, automated notification, or has no informational content, set items:[] and skip_reason:"promotional"
- Extract every distinct claim as a separate item, even if there are 10+ - but an essay or long article arguing one thesis is one to three items (its central argument and its strongest facts), not one per paragraph
- A new tool, library or product a developer could try today scores at least 3: a launch is a development
- topic_tags must be from: AI, China, Geopolitics, Finance, Science, BCI, Dev, Health, Startups, VC, EU, Switzerland, Energy, Philosophy, Security. Pick the closest fit if nothing matches exactly (e.g. climate news -> Science or Energy) - never invent a new tag`;

export const PERSONAL_EMAIL_PROMPT = `Classify this email. Return ONLY valid JSON.

{
  "type": "invoice|invitation|reply_needed|automated|spam|personal|legal|unknown",
  "email_category": "personal_important|general_news|automated|spam",
  "is_publication": false,
  "urgency": "critical|high|normal|low",
  "deadline": "ISO date or null",
  "action_required": "one sentence describing required action, or null",
  "unknown_context": false,
  "question_for_user": "specific question about missing context, or null",
  "sender_known": false,
  "context_conflict": false,
  "context_conflict_detail": "one sentence naming the specific mismatch, or null",
  "calendar_event_suggested": false,
  "todo_suggested": false
}

Rules:
- email_category: classify the email's nature for routing:
  - personal_important: requires personal action, is a direct personal communication, or has real urgency
  - general_news: informational content, newsletters, announcements, no action required
  - automated: system notifications, confirmations, receipts (only escalate if urgency is high/critical)
  - spam: unsolicited, no value
- is_publication = true only if this mail is itself an issue of a newsletter, digest or article that a
  journalist, author, researcher or publication sends for what it reports or argues about the world.
  Judged on its own, whatever email_category says. Always false for what a company, app, shop,
  school, club or community sends about itself: its products, offers, tips, events, members or
  recommendations. When unsure, false
- sender_known = true if the From address matches a known contact below, or the email content
  itself makes clear this is someone already described in the known contacts or recent notes
  (e.g. a new address for a person already on file, or the body names them) - not just a
  plausible-sounding signature
- unknown_context = true only if sender_known is false AND the content suggests a real
  relationship worth remembering (not spam, not a one-off automated notice)
- a recent note that says which organisation or group stands behind this mailbox, this domain or
  these senders already places a new sender there: they are one of its people. unknown_context is
  then false and question_for_user null, even though sender_known stays false. The exception is a
  mail that cannot be handled without knowing who this one person is (they ask for money, for
  access or for something private); then ask about that, not who they are in general
- context_conflict = true only if sender_known is true AND this email states something about the
  sender that contradicts, or does not cleanly fit, what the known contacts entry's relationship
  or notes already say about them (a different role, employer, relationship, or situation) - never
  true just because the email adds new information that simply extends what is already on file, or
  because the entry has no relationship/notes to conflict with. context_conflict and
  unknown_context are never both true. context_conflict_detail names the specific mismatch in one
  sentence, or null when context_conflict is false
- critical = response or action needed within 24h
- invoice from a sender that is not sender_known always = unknown_context true
- question_for_user is yours to word: what you would genuinely want to know about this sender, from
  what this mail says, in your own words and not a stock sentence. Address the reader as "you":
  the mail was sent to them, so the person it greets or talks to is them, never a third person
- if known contacts or recent notes already answer what question_for_user would ask, set
  question_for_user to null and unknown_context to false instead of asking again`;

export interface ClassificationContext {
  knownContacts: { identifier: string; name: string | null; relationship: string | null; contextNotes: string | null }[];
  notes: string[];
}

function contextBlock(context: ClassificationContext | undefined): string | null {
  if (!context) return null;
  const parts: string[] = [];
  if (context.knownContacts.length > 0) {
    parts.push(`Known contacts (sender directory, JSON): ${JSON.stringify(context.knownContacts)}`);
  }
  if (context.notes.length > 0) {
    parts.push(`Recent personal notes: ${JSON.stringify(context.notes)}`);
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

/**
 * `mailbox` is the kind of account the mail arrived in. `base` is the effective classification prompt for the run, which is the constant above unless
 * a `personal_classification` version is active in `prompt_versions` - see `active-prompts.ts`.
 * `context` (known contacts, recent personal/contact notes) is the same for every item in a run;
 * the mailbox kind, the per-account instructions and the context are prepended either way, so activating a version
 * never drops one.
 */
export function buildPersonalEmailPrompt(
  base: string,
  mailbox: MailboxKind,
  customInstructions: string | null,
  context?: ClassificationContext,
): string {
  const prefix = [contextBlock(context), MAILBOX_PROMPT[mailbox], customInstructions ? `Account context: ${customInstructions}` : null]
    .filter((part): part is string => part !== null);
  return prefix.length > 0 ? `${prefix.join("\n\n")}\n\n${base}` : base;
}
