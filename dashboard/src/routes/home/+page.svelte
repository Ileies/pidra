<script lang="ts">
  // `/home`: what PIDRA is, for people without an account, with the launch-email sign-up and the beta's way in.
  // Server-rendered only (`csr = false` in `+page.server.ts`): no handlers here, links and forms load documents.
  // Copy rule: claim only what an ordinary account gets. Calendar, tasks and SMS are the owner's alone.
  import "#lib/home/home.css";
  import headlineFont from "#lib/fonts/schibsted-grotesk-latin-wght-normal.woff2";
  import NotifyForm from "#lib/home/NotifyForm.svelte";
  import Questions from "#lib/home/Questions.svelte";
  import SampleBriefing from "#lib/home/SampleBriefing.svelte";
  import { CONTENT_LANGUAGES } from "$pipeline/config/languages";
  import type { ActionData, PageData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();

  const title = "PIDRA: the morning paper, written for one reader";
  const description =
    "PIDRA reads your mail, your newsletters and the day’s news, and writes you one short briefing every morning. Get one email the day it opens.";

  const parts = [
    {
      name: "What needs you",
      text: "Replies someone is waiting for, bills, deadlines, plans that changed. Pulled out of your mail and sorted by urgency, so it comes first.",
    },
    {
      name: "What happened",
      text: "News researched that same morning, about the world, your city and the subjects you follow. Every story links to where it came from.",
    },
    {
      name: "What your newsletters said",
      text: "All the ones you never get round to, read for you and grouped by subject. If you’ve already been told, it’s left out.",
    },
  ];

  const desks = [
    ["The world", "What matters today, wherever it happened."],
    ["Home", "Your city and your country."],
    ["Your beat", "The one subject you care about most, followed closely."],
    ["Your fields", "Everything else you keep an eye on."],
    ["Talk of the day", "What people will bring up at lunch."],
    ["Something different", "One story you’d never have gone looking for."],
  ];

  const promises = [
    ["Your mailbox stays as it was.", "PIDRA opens it read-only. It never sends, deletes or marks a message."],
    ["You can check every line.", "Open an entry and you see the mail, the article or the newsletter behind it."],
    ["You know who does the reading.", "OpenAI’s models read and summarise your text, with storage of those requests switched off."],
    ["It isn’t for sale.", "No ads, and nobody buys your data. Ask for a copy of it, or have it deleted."],
  ];
</script>

<svelte:head>
  <title>{title}</title>
  <meta name="description" content={description} />
  <link rel="canonical" href="{data.origin}/home" />
  <link rel="preload" href={headlineFont} as="font" type="font/woff2" crossorigin="anonymous" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="PIDRA" />
  <meta property="og:title" content="The morning paper, written for one reader" />
  <meta property="og:description" content={description} />
  <meta property="og:url" content="{data.origin}/home" />
  <meta property="og:image" content="{data.origin}/og.png" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta name="twitter:card" content="summary_large_image" />
</svelte:head>

<div class="home flex-1 overflow-x-clip text-[17px] leading-relaxed">
  <header class="home-night bg-(--home-night) text-white">
    <div class="mx-auto flex max-w-6xl items-center justify-between gap-4 px-5 pt-[calc(1.25rem+var(--safe-t))] sm:px-8">
      <span class="flex items-center gap-2.5 text-xl font-bold tracking-tight">
        <img src="/icons/icon.svg" alt="" width="36" height="36" class="h-9 w-9" />
        PIDRA
      </span>
      <p class="flex items-center gap-3 text-(--home-mist)">
        <span class="hidden sm:inline">In the private beta?</span>
        <a href="/login" class="inline-flex h-11 items-center rounded-lg border border-(--home-mist)/50 px-5 font-semibold text-white no-underline transition-colors hover:border-white hover:bg-white hover:text-(--home-night) hover:no-underline">Log in</a>
      </p>
    </div>
  </header>

  <main>
    <div class="home-night home-dawn text-white">
      <div class="mx-auto grid max-w-6xl gap-14 px-5 pt-14 sm:px-8 sm:pt-20 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] lg:gap-16 lg:pt-20">
        <div class="flex flex-col gap-8">
          <h1>The morning paper, written for one reader.</h1>
          <p class="max-w-[46ch] text-xl leading-relaxed text-(--home-mist)">
            PIDRA reads your mail, your newsletters and the day’s news while you sleep. You wake up to one short briefing: what
            needs you first, then what’s worth knowing.
          </p>
          <NotifyForm
            id="notify"
            joined={data.list === "joined"}
            email={form?.form === "join" ? form.email : ""}
            error={form?.form === "join" ? form.error : undefined}
          />
        </div>

        <!-- Hangs over the horizon: the margin has to exceed the caption's height, which is set in ink on the paper below. -->
        <div class="home-rise -mb-48 lg:-mb-60">
          <SampleBriefing today={data.today} />
          <p class="mt-6 text-(--home-ink-soft)">That’s a sample. Open an entry to see where it came from, as you would in the app.</p>
        </div>
      </div>
    </div>

    <section aria-labelledby="parts" class="mx-auto max-w-6xl px-5 pt-68 pb-20 sm:px-8 sm:pb-28 lg:pt-80">
      <h2 id="parts" class="max-w-[18ch]">Three parts, in the order you need them.</h2>
      <div class="mt-12 grid gap-10 md:grid-cols-3 md:gap-0 md:divide-x md:divide-(--home-rule)">
        {#each parts as part (part.name)}
          <div class="flex flex-col gap-3 border-t-2 border-t-(--home-ink) pt-5 md:px-7 md:first:pl-0 md:last:pr-0">
            <h3>{part.name}</h3>
            <p class="text-(--home-ink-soft)">{part.text}</p>
          </div>
        {/each}
      </div>
    </section>

    <section aria-labelledby="desks" class="bg-(--home-mist)">
      <div class="mx-auto grid max-w-6xl gap-12 px-5 py-20 sm:px-8 sm:py-28 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)] lg:gap-20">
        <div class="flex flex-col gap-5">
          <h2 id="desks">Six news desks work for you.</h2>
          <p class="max-w-[44ch] text-(--home-ink-soft)">
            Each one covers its own patch and searches the web every morning. A story only counts with a source the search really found,
            and the pile is cut down to what fits over a coffee.
          </p>
        </div>
        <dl class="border-t border-(--home-ink-soft)/40">
          {#each desks as [name, covers] (name)}
            <div class="grid gap-x-8 border-b border-(--home-ink-soft)/40 py-4 sm:grid-cols-[13rem_1fr] sm:items-baseline">
              <dt class="text-lg font-semibold">{name}</dt>
              <dd class="text-(--home-ink-soft)">{covers}</dd>
            </div>
          {/each}
        </dl>
      </div>
    </section>

    <section aria-labelledby="learns" class="mx-auto grid max-w-6xl gap-12 px-5 py-20 sm:px-8 sm:py-28 lg:grid-cols-2 lg:gap-20">
      <div class="flex flex-col gap-5">
        <h2 id="learns">It gets to know what you’d skip.</h2>
        <p class="max-w-[52ch] text-(--home-ink-soft)">
          Tell it something once and tomorrow’s briefing follows it. Sources that keep wasting your time
          lose their say. And when PIDRA isn’t sure about something, it asks you instead of guessing.
        </p>
        <p class="max-w-[52ch] text-(--home-ink-soft)">
          Have it read to you on the way to work, or open it on the train: it works without a signal. It writes in
          {Object.keys(CONTENT_LANGUAGES).length} languages.
        </p>
      </div>
      <div class="scheme-dark flex flex-col gap-4 self-center text-surface-200">
        <figure class="rounded-2xl border border-surface-700 bg-surface-950 p-5 sm:mr-10">
          <figcaption class="text-sm text-surface-400">Your note</figcaption>
          <p class="mt-1.5 text-lg text-surface-50">From now on, skip transfer rumours. Only tell me when a deal is signed.</p>
        </figure>
        <figure class="rounded-2xl border border-surface-700 bg-surface-950 p-5 sm:ml-10">
          <figcaption class="text-sm text-surface-400">PIDRA asks</figcaption>
          <p class="mt-1.5 text-lg text-surface-50">Three mails this week came from a “Mr Okafor” about a garden wall. Is he a neighbour or a builder?</p>
          <p class="mt-3 border-t border-surface-700 pt-3"><span class="text-surface-400">You:</span> The builder. Always show me his mails.</p>
        </figure>
      </div>
    </section>

    <section aria-labelledby="trust" class="border-t border-(--home-rule)">
      <div class="mx-auto max-w-6xl px-5 py-20 sm:px-8 sm:py-28">
        <h2 id="trust" class="max-w-[20ch]">It reads your mail, so here’s the deal.</h2>
        <div class="mt-12 grid gap-x-16 gap-y-10 md:grid-cols-2">
          {#each promises as [name, text] (name)}
            <div class="flex max-w-[48ch] flex-col gap-2">
              <h3>{name}</h3>
              <p class="text-(--home-ink-soft)">{text}</p>
            </div>
          {/each}
        </div>
      </div>
    </section>

    <section aria-labelledby="questions" class="mx-auto grid max-w-6xl gap-10 px-5 pb-20 sm:px-8 sm:pb-28 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] lg:gap-20">
      <h2 id="questions">Questions</h2>
      <Questions
        left={data.list === "left"}
        email={form?.form === "leave" ? form.email : ""}
        error={form?.form === "leave" ? form.error : undefined}
      />
    </section>

    <section aria-labelledby="open" class="home-night bg-(--home-night) text-white">
      <div class="mx-auto flex max-w-6xl items-center justify-between gap-16 px-5 py-20 sm:px-8 sm:py-28">
        <div class="flex min-w-0 flex-1 flex-col gap-8">
          <h2 id="open" class="max-w-[14ch]">Be there for the first edition.</h2>
          <NotifyForm id="notify-again" joined={data.list === "joined"} />
        </div>
        <img src="/icons/icon.svg" alt="" width="320" height="320" loading="lazy" class="hidden h-80 w-80 shrink-0 lg:block" />
      </div>
    </section>
  </main>

  <footer class="home-night border-t border-(--home-forest) bg-(--home-night) text-(--home-mist)">
    <div class="mx-auto flex max-w-6xl flex-wrap items-center gap-x-7 gap-y-2 px-5 pt-5 pb-[calc(1.25rem+var(--safe-b))] sm:px-8">
      <span class="basis-full font-semibold text-white sm:mr-auto sm:basis-auto">PIDRA</span>
      <a href="/login" class="py-2 text-inherit">Log in</a>
      <a href="/privacy" class="py-2 text-inherit">Privacy</a>
      <a href="/terms" class="py-2 text-inherit">Terms</a>
      <a href="/imprint" class="py-2 text-inherit">Imprint</a>
    </div>
  </footer>
</div>
