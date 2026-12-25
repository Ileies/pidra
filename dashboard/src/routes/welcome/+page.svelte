<script lang="ts">
  // `/welcome` (online-only): the first-run checklist of a new account. Nothing is required; each
  // card shows whether its step is done and links to the page that owns it. Writers are in
  // `+page.server.ts`: language, one-tap starter feeds and the starter questions.
  import { enhance } from "$app/forms";
  import Page from "#lib/components/Page.svelte";
  import Badge from "#lib/components/Badge.svelte";
  import Card from "#lib/components/Card.svelte";
  import { toastFormResult } from "#lib/toast.svelte.js";
  import { CONTENT_LANGUAGES } from "$pipeline/config/languages";
  import { nextBriefing } from "$pipeline/config/schedule";
  import { fmtTime } from "#lib/format.js";
  import { STARTER_FEEDS } from "#lib/onboarding.js";
  import type { ActionData, PageData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();
  $effect(() => toastFormResult(form));

  const state = $derived(data.state);
  const added = $derived(new Set(data.addedFeeds));
</script>

{#snippet status(done: boolean, doneText = "Done")}
  <Badge tone={done ? "success" : "muted"}>{done ? doneText : "To do"}</Badge>
{/snippet}

<Page title="Welcome" size="app" class="flex flex-col gap-6">
  <h1 class="text-xl font-bold text-surface-50">Welcome to PIDRA</h1>

  <div class="flex flex-1 flex-col gap-4 max-w-3xl mx-auto w-full">
    <p class="text-sm text-surface-300">
      PIDRA writes you a briefing from your mail, your sources and the news. Your account starts empty:
      these steps teach it what to read and what matters to you. None is required, and every one can
      be changed later in Settings.
    </p>

    <Card as="section" class="px-4 sm:px-5 py-4 flex flex-col gap-3">
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-sm font-semibold text-surface-100">1. Language</h2>
        {@render status(state.languageChosen, "Saved")}
      </div>
      <p class="text-xs text-surface-400">The language your briefing, questions and assistant replies are written in.</p>
      <form method="POST" action="?/language" use:enhance class="flex flex-col gap-2 sm:flex-row sm:items-center">
        <select name="contentLanguage" aria-label="Content language" value={data.contentLanguage} class="input-base-flush font-normal sm:w-64">
          {#each Object.entries(CONTENT_LANGUAGES) as [code, lang] (code)}
            <option value={code}>{lang.native}{lang.native === lang.name ? "" : ` (${lang.name})`}</option>
          {/each}
        </select>
        <button class="btn btn-sm btn-primary self-start">Save language</button>
      </form>
    </Card>

    <Card as="section" class="px-4 sm:px-5 py-4 flex flex-col gap-3">
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-sm font-semibold text-surface-100">2. A mail account</h2>
        {@render status(state.emailAccounts > 0, `${state.emailAccounts} connected`)}
      </div>
      <p class="text-xs text-surface-400">
        Connect a mailbox over IMAP so personal mail and the newsletters you receive can be read. The
        password is stored encrypted and is never shown again. Without one, your briefing has no mail in it.
      </p>
      <a href="/settings/email-accounts" class="btn btn-sm btn-surface self-start">{state.emailAccounts > 0 ? "Manage mail accounts" : "Connect a mail account"}</a>
    </Card>

    {#if data.rss}
    <Card as="section" class="px-4 sm:px-5 py-4 flex flex-col gap-3">
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-sm font-semibold text-surface-100">3. News sources</h2>
        {@render status(state.feeds > 0, `${state.feeds} added`)}
      </div>
      <p class="text-xs text-surface-400">
        Add a few feeds to read every morning. You can add any feed address later; the news desks also
        search the web for your topics without any feed.
      </p>
      <ul class="flex flex-col gap-2">
        {#each STARTER_FEEDS as feed (feed.key)}
          <li class="flex items-center justify-between gap-3">
            <span class="min-w-0 text-sm text-surface-100">{feed.name} <span class="text-xs text-surface-400">{feed.about}</span></span>
            {#if added.has(feed.url)}
              <Badge tone="success">Added</Badge>
            {:else}
              <form method="POST" action="?/addFeed" use:enhance class="shrink-0">
                <input type="hidden" name="key" value={feed.key} />
                <button class="btn btn-sm btn-surface">Add</button>
              </form>
            {/if}
          </li>
        {/each}
      </ul>
      <a href="/settings/newsletters" class="text-xs text-primary-300 hover:text-primary-200 self-start">Add your own feed &rarr;</a>
    </Card>
    {/if}

    {#if data.assistant}
    <Card as="section" class="px-4 sm:px-5 py-4 flex flex-col gap-3">
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-sm font-semibold text-surface-100">{data.rss ? 4 : 3}. A few questions about you</h2>
        {@render status(state.questions > 0, "Asked")}
      </div>
      <p class="text-xs text-surface-400">
        Where you live, which topics matter, what to leave out. Answer them on the Questions page and
        the assistant applies each answer to your notes. Skip any you like.
      </p>
      <div class="flex flex-wrap items-center gap-3">
        <form method="POST" action="?/starterQuestions" use:enhance>
          <button class="btn btn-sm btn-surface">{state.questions > 0 ? "Add any missing questions" : "Ask me a few questions"}</button>
        </form>
        <a href="/questions" class="text-xs text-primary-300 hover:text-primary-200">Open the questions &rarr;</a>
      </div>
    </Card>
    {/if}

    <Card as="section" class="px-4 sm:px-5 py-4 flex flex-col gap-3">
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-sm font-semibold text-surface-100">Your first briefing</h2>
        {@render status(state.reports > 0, "Ready")}
      </div>
      <p class="text-xs text-surface-400">
        {state.reports > 0
          ? "Your briefings are on the report page."
          : `Briefings are written every morning, starting at ${fmtTime(nextBriefing(new Date()), false)}. The report page says when your first one arrives.`}
      </p>
      <a href="/" class="btn btn-sm btn-primary self-start">Open the report page</a>
    </Card>
  </div>
</Page>
