<script lang="ts">
  /**
   * A short, invented briefing drawn with the report's own pieces (`Badge`, `URGENCY_META`, the prose and chevron
   * rules), so the homepage shows what the app shows. Entries open to their sources like on `/[date]`, here through
   * `<details>`. Everything in it is fictional: never put real mail, people or publications here.
   */
  import Badge from "#lib/components/Badge.svelte";
  import { URGENCY_META, type Urgency } from "#lib/report/types.js";

  interface Source {
    kind: "Mail" | "Newsletter" | "News";
    from: string;
    line: string;
  }

  let { today }: { today: string } = $props();

  const personal: { urgency: Urgency; lead: string; text: string; open?: boolean; sources: Source[] }[] = [
    {
      urgency: "high",
      lead: "The dentist has to move your 09:00.",
      text: "They can do 14:30 the same day and need a yes by noon.",
      open: true,
      sources: [{ kind: "Mail", from: "Linden Dental Practice", line: "Change to your appointment" }],
    },
    {
      urgency: "normal",
      lead: "Your electricity goes up by €18 a month.",
      text: "The new rate starts on the 1st. You can still switch until the 20th.",
      sources: [{ kind: "Mail", from: "Your electricity provider", line: "New rates from next month" }],
    },
  ];

  const world: { section: string; group: string; lead: string; text: string; sources: Source[] }[] = [
    {
      section: "News",
      group: "Your city",
      lead: "Night trams start in spring.",
      text: "The council approved two weekend lines after three years of arguing about them.",
      sources: [
        { kind: "News", from: "Harbour Courier", line: "Council votes 31 to 18 for night service" },
        { kind: "News", from: "City council", line: "Minutes of the session, item 7" },
      ],
    },
    {
      section: "Intelligence Briefing",
      group: "Energy",
      lead: "Batteries got cheaper for the third time this year.",
      text: "Two of your newsletters disagree on what follows: one expects cheaper cars, the other closed factories.",
      sources: [
        { kind: "Newsletter", from: "The Copper Wire", line: "Expects car prices to follow by summer" },
        { kind: "Newsletter", from: "Cell by Cell", line: "Expects the smaller plants to give up first" },
      ],
    },
  ];
</script>

{#snippet entry(lead: string, text: string, sources: Source[], accent = "", open = false)}
  <details {open} class="group {accent ? `border-l-2 pl-3 ${accent}` : ''}">
    <summary class="-mx-2 -my-1 cursor-pointer rounded-md px-2 py-1 transition-colors hover:bg-surface-900">
      <div class="report-body entry-prose text-[15px] leading-relaxed text-surface-200">
        <p class="mb-0!"><strong>{lead}</strong> {text}</p>
      </div>
    </summary>
    <ul class="mt-3 flex flex-col gap-2">
      {#each sources as source (source.from)}
        <li class="rounded-lg border border-surface-700 bg-surface-900 px-3 py-2 text-sm">
          <span class="flex items-center gap-2 text-surface-400">
            <Badge tone="neutral">{source.kind}</Badge>
            <span class="min-w-0 truncate">{source.from}</span>
          </span>
          <span class="mt-1 block text-surface-100">{source.line}</span>
        </li>
      {/each}
    </ul>
  </details>
{/snippet}

<article
  aria-label="Sample briefing"
  class="scheme-dark flex flex-col gap-7 rounded-2xl border border-surface-700 bg-surface-950 px-5 py-6 text-surface-200 shadow-[0_32px_64px_-28px_rgb(4_16_11/0.6)] sm:px-7"
>
  <header class="text-center">
    <p class="text-base font-semibold text-surface-50 tabular-nums">{today}</p>
    <p class="text-sm text-primary-400">Today</p>
  </header>

  <section class="flex flex-col gap-4">
    <p class="border-b border-surface-700 pb-2 text-lg font-semibold text-surface-50">Personal Action Center</p>
    {#each personal as item (item.lead)}
      {@const meta = URGENCY_META[item.urgency]}
      <div class="flex flex-col gap-3">
        <div><Badge tone={meta.tone}>{meta.label}</Badge></div>
        {@render entry(item.lead, item.text, item.sources, meta.accent, item.open)}
      </div>
    {/each}
  </section>

  {#each world as item (item.lead)}
    <section class="flex flex-col gap-3">
      <p class="border-b border-surface-700 pb-2 text-lg font-semibold text-surface-50">{item.section}</p>
      <p class="text-sm font-semibold tracking-wider text-surface-300 uppercase">{item.group}</p>
      {@render entry(item.lead, item.text, item.sources)}
    </section>
  {/each}
</article>
