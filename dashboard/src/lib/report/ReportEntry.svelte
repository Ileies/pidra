<script lang="ts">
  /**
   * One entry of the briefing: prose plus an in-place expansion (ExtractionCard list, RateButtons,
   * link to the shareable `/[date]/detail/[ids]` page). Used by `/[date]` and NewsSection.
   * Cards are read from the offline mirror (`extractionsFor`), so expanding works offline.
   * Rating targets the entry's first ref id; `ratings` / `onRate` are owned by the page.
   */
  import { extractionsFor, type MirroredExtraction } from "#lib/offline/repo.js";
  import ExtractionCard from "#lib/report/ExtractionCard.svelte";
  import { markEntryHintSeen } from "#lib/report/entry-hint.svelte.js";
  import { reportPlayer } from "#lib/report/player.svelte.js";
  import QuickActions from "#lib/report/QuickActions.svelte";
  import RateButtons from "#lib/report/RateButtons.svelte";
  import type { QuickAction } from "#lib/report/types.js";
  import type { RenderedEntry } from "#lib/server/reports.js";

  interface Props {
    entry: RenderedEntry;
    date: string;
    ratings: Record<string, string | null>;
    onRate: (extractionId: string, eventType: string | null) => void;
    /** A left accent bar, for the urgency groups in Section 2. */
    accent?: string;
    /** The quick actions for the mails this entry cites. The page assigns each to one entry. */
    actions?: QuickAction[];
    /** `p:group:entry`, `n:group:entry`, `i:group:entry` or `a:entry`: the id the audio chapters (`src/audio/chapters.ts`) use for this entry. */
    entryId?: string;
    /** No legacy outbox, audio, or quick actions on the locally scoped profile path. */
    readOnly?: boolean;
    loadExtractions?: (ids: string[]) => Promise<MirroredExtraction[]>;
  }

  let { entry, date, ratings, onRate, accent, actions = [], entryId, readOnly = false, loadExtractions }: Props = $props();

  let open = $state(false);
  /** Being read aloud right now. The player's position is an estimate, so this follows it loosely. */
  const speaking = $derived(!readOnly && entryId != null && reportPlayer.open && reportPlayer.date === date && reportPlayer.activeEntry === entryId);
  let items = $state<MirroredExtraction[] | null>(null);
  let loadId = 0;
  let openedKey = $state("");
  const entryKey = $derived(`${date}:${entry.refIds.join(",")}`);
  const showing = $derived(open && (!readOnly || openedKey === entryKey));

  const href = $derived(`/${date}/detail/${entry.refIds.join(",")}`);
  const missing = $derived(items ? entry.refIds.length - items.length : 0);

  const expandable = $derived(entry.refIds.length > 0);

  async function toggle() {
    open = !showing;
    const call = ++loadId;
    if (!open) return;
    // Read on every open rather than once: a rating given since, or a sync, is in the mirror.
    if (!readOnly) {
      markEntryHintSeen();
      items = await extractionsFor(null, entry.refIds);
      return;
    }
    const key = entryKey;
    openedKey = key;
    items = null;
    const rows = await (loadExtractions?.(entry.refIds) ?? Promise.resolve([])).catch(() => []);
    if (call === loadId && entryKey === key) items = rows;
  }

  /** A tap anywhere on the entry opens it, except where the tap meant something else: a link in
   *  the prose, a rating button, or the end of a text selection (a drag to copy must not toggle). */
  function onSurfaceClick(event: MouseEvent) {
    if (event.button !== 0 || !(event.target instanceof Element)) return;
    if (event.target.closest("a, button")) return;
    if (!window.getSelection()?.isCollapsed) return;
    void toggle();
  }

  function onSurfaceKeydown(event: KeyboardEvent) {
    // Only when the entry itself has focus; Enter on a link or button inside keeps its own meaning.
    if (event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    void toggle();
  }
</script>

<div class="group flex flex-col gap-2 {accent ? `border-l-2 pl-3 ${accent}` : ''}">
  <!-- The entry is the control (no button). The chevron is `.entry-prose` in app.css. `role="group"`
       rather than "button" because the prose holds links, which a button would hide from a screen reader. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
  <div
    role="group"
    data-expandable={expandable ? "" : undefined}
    tabindex={expandable ? 0 : undefined}
    onclick={expandable ? onSurfaceClick : undefined}
    onkeydown={expandable ? onSurfaceKeydown : undefined}
    aria-current={speaking ? "true" : undefined}
    class="flex items-start gap-3 -mx-2 -my-1 px-2 py-1 rounded-md transition-colors {speaking ? 'bg-primary-950' : ''} {expandable
      ? `cursor-pointer outline-none [-webkit-tap-highlight-color:transparent] active:bg-surface-800 focus-visible:ring-2 focus-visible:ring-primary-500 ${speaking ? '' : 'hover:bg-surface-900'}`
      : ''}"
  >
    <div class="report-body min-w-0 flex-1 text-sm {expandable ? 'entry-prose' : ''}" data-open={showing ? '' : undefined}>
      {@html entry.html}
    </div>

    {#if expandable}
      <span class="sr-only">{showing ? "Details shown. Press Enter to hide." : "Press Enter for details."}</span>
    {/if}
  </div>

  {#if showing}
    <div class="flex flex-col gap-2 pl-1">
      {#if missing > 0}
        <!-- Should not happen: the snapshot mirrors every extraction a mirrored report cites. If it
             does, say so rather than show fewer cards than the button promised. -->
        <p class="text-surface-400 text-xs">
          {missing === 1 ? "One source is" : `${missing} sources are`} not in the offline copy{readOnly
            ? "."
            : ` yet; the next sync brings ${missing === 1 ? "it" : "them"}.`}
        </p>
      {/if}
      {#each items ?? [] as item (item.id)}
        <ExtractionCard {item} compact />
      {/each}
      <div class="flex items-center justify-between gap-3">
        {#if items}
          <a href={href} class="text-xs text-surface-400 hover:text-surface-200">Open the full detail page →</a>
        {:else}
          <span></span>
        {/if}
        {#if !readOnly}
          <RateButtons
            extractionId={entry.refIds[0]}
            rating={ratings[entry.refIds[0]] ?? null}
            {onRate}
          />
        {/if}
      </div>
    </div>
  {/if}

  <!-- After the expansion, so the sources sit directly under the prose they belong to. -->
  <QuickActions {actions} {readOnly} />
</div>
