<!--
  /[date]/detail/[ids]: the extractions behind one report entry (shareable deep link and no-JS
  fallback for ReportEntry's inline expansion). `+page.ts` reads them from the offline mirror and
  lists the ids it lacks in `data.missing`, which this page fetches live from `GET /api/extractions`.
  Composes ExtractionCard and RateButtons; the `?/deepen` action (online only) calls the bridge.
-->
<script lang="ts">
  import { enhance } from "$app/forms";
  import { setPageContext } from "#lib/assistant/state.svelte.js";
  import Page from "#lib/components/Page.svelte";
  import Spinner from "#lib/components/Spinner.svelte";
  import ExtractionCard from "#lib/report/ExtractionCard.svelte";
  import RateButtons from "#lib/report/RateButtons.svelte";
  import { toastFormResult } from "#lib/toast.svelte.js";
  import { localProfileMode } from "#lib/offline/profile-mode.js";
  import { profileMissingExcerpts, profileRawContent } from "#lib/report/profile-reading.js";
  import { offline } from "#lib/offline/state.svelte.js";
  import { netJson } from "#lib/offline/net.js";
  import { navOrigin } from "#lib/navOrigin.svelte.js";
  import type { PageData, ActionData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();

  $effect(() => { if (!localProfileMode) toastFormResult(form); });

  // Still the `report` surface: these items are read material behind a briefing paragraph.
  $effect(() => {
    if (localProfileMode) return;
    setPageContext({
      surface: "report",
      route: `/${data.date}/detail/${data.ids}`,
      digest: `Detail view for the ${data.date} briefing: ${items.length} item(s) from ${
        [...new Set(items.map((item) => item.sourceName).filter(Boolean))].join(", ") || "an unknown source"
      }.`,
    });
  });

  // Whoever linked here (a source page, feedback, ...) is the way back; the report is the fallback.
  const back = $derived((localProfileMode ? null : navOrigin.back) ?? { href: `/${data.date}`, label: data.date });

  let loading = $state(false);

  // Items the mirror does not hold (filtered ones, or older than the mirror window) come live.
  let fetched = $state<PageData["items"]>([]);
  let fetching = $state(false);
  let fetchFailed = $state(false);
  $effect(() => {
    const missing = data.missing;
    fetched = [];
    fetchFailed = false;
    fetching = false;
    if (missing.length === 0) return;
    const request = new AbortController();
    fetching = true;
    const load = localProfileMode
      ? profileMissingExcerpts(missing, request.signal)
      : netJson<{ items: PageData["items"] }>(
        `/api/extractions?ids=${encodeURIComponent(missing.join(","))}`, { signal: request.signal },
      ).then((body) => body.items);
    void load
      .then((rows) => {
        if (!request.signal.aborted) fetched = rows;
      })
      .catch(() => {
        if (!request.signal.aborted) fetchFailed = true;
      })
      .finally(() => {
        if (!request.signal.aborted) fetching = false;
      });
    return () => request.abort();
  });

  const items = $derived.by(() => {
    if (!localProfileMode) return [...data.items, ...fetched];
    return [...new Map([...fetched, ...data.items].map((item) => [item.id, item])).values()];
  });

  // Optimistic, re-synced whenever the load function returns fresh rows.
  let ratings = $derived<Record<string, string | null>>(
    Object.fromEntries(items.map((item) => [item.id, item.rating ?? null])),
  );

  function onRate(extractionId: string, eventType: string | null) {
    ratings = { ...ratings, [extractionId]: eventType };
  }
</script>

<Page title="Detail {data.date}" size="read" class="flex flex-col gap-8">
  <a href={back.href} class="text-xs text-surface-400 hover:text-surface-200 no-underline">← {back.label}</a>

  <div class="flex flex-col gap-5">
    {#if fetching && items.length === 0}
      <p class="text-sm text-surface-400 flex items-center gap-2"><Spinner label="Loading" /> Loading…</p>
    {:else if items.length === 0 && !data.mirrorEmpty}
      <p class="text-sm text-surface-400">
        {fetchFailed ? "These items are not saved on this device and need the connection." : "Items not found."}
      </p>
    {/if}
    {#each items as item (item.id)}
      <div class="flex flex-col gap-2">
        <ExtractionCard {item} loadRaw={localProfileMode ? profileRawContent : undefined} />
        {#if !localProfileMode}
          <div class="flex items-center gap-2 pl-1">
            <span class="text-xs text-surface-400">Relevance signal:</span>
            <RateButtons extractionId={item.id} rating={ratings[item.id] ?? null} {onRate} />
          </div>
        {/if}
      </div>
    {/each}
  </div>

  {#if !localProfileMode}
    <section class="border-t border-surface-700 pt-6 flex flex-col gap-3">
      <h2 class="text-base font-semibold text-surface-50">Go deeper</h2>
      <p class="text-sm text-surface-300">
        Fetches fresh web results and writes a personalised analysis, without repeating what the
        report already said.
      </p>

      <form
        method="POST"
        action="?/deepen"
        use:enhance={() => {
          loading = true;
          return async ({ update }) => {
            await update();
            loading = false;
          };
        }}
      >
        <button
          type="submit"
          class="btn btn-lg btn-primary"
          disabled={loading || offline.isOffline}
        >
          {#if loading}<Spinner label="Analysing" />{/if}
          {loading ? "Analysing…" : "Summarise and go deeper"}
        </button>
      </form>
      {#if offline.isOffline}
        <p class="text-xs text-surface-400">Going deeper needs the connection.</p>
      {/if}

      {#if form?.deepDiveHtml}
        <div class="report-body mt-2 bg-surface-900 border border-surface-700 rounded-lg px-4 sm:px-6 py-5">
          {@html form.deepDiveHtml}
        </div>
      {/if}
    </section>
  {/if}
</Page>
