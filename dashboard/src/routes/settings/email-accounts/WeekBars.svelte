<script lang="ts">
  /**
   * Mails per week as bars, oldest week first (`MailboxActivity.weeks`). `mini` is the bare trend in a table row, scaled to
   * its own highest week, since the figure sits in the column beside it. The full one carries every count on its bar, so
   * nothing hides behind a hover. A `null` week (mailbox not connected yet) stays empty, a zero week shows its 0.
   */
  import { weekRange } from "#lib/mailbox.js";
  import { fmtDay, fmtNum } from "#lib/format.js";

  let { weeks, mini = false }: { weeks: (number | null)[]; mini?: boolean } = $props();

  const now = Date.now();
  const known = $derived(weeks.filter((count) => count !== null));
  const max = $derived(Math.max(1, ...known));
  /** A week with any mail stays visible next to a far busier one. */
  const height = (count: number, full: number) => (count === 0 ? 1 : Math.max(2, Math.round((count / max) * full)));
  const span = (index: number) => {
    const { from, to } = weekRange(index, now);
    return `${fmtDay(from)} to ${fmtDay(to)}`;
  };
  const summary = $derived(
    known.length === 0
      ? "No full history yet"
      : `Mails per week over ${known.length} ${known.length === 1 ? "week" : "weeks"}: ${fmtNum(Math.min(...known))} to ${fmtNum(Math.max(...known))}, latest ${fmtNum(known[known.length - 1])}`,
  );
</script>

{#if mini}
  <span class="inline-flex h-6 items-end gap-0.5 align-middle" role="img" aria-label={summary} title={summary}>
    {#each weeks as count, index (index)}
      <span
        class="w-1.5 {count ? 'rounded-t-sm bg-primary-500' : count === 0 ? 'bg-surface-600' : ''}"
        style:height="{count === null ? 0 : height(count, 24)}px"
      ></span>
    {/each}
  </span>
{:else}
  <div class="flex flex-col gap-1.5">
    <ol class="flex h-32 items-stretch gap-0.5 border-b border-surface-600" aria-label="Mails per week, oldest first">
      {#each weeks as count, index (index)}
        <li
          class="group flex min-w-0 flex-1 flex-col items-center justify-end"
          title="{span(index)}: {count === null ? 'not connected yet' : `${fmtNum(count)} ${count === 1 ? 'mail' : 'mails'}`}"
        >
          <span class="sr-only">{span(index)}:</span>
          {#if count === null}
            <span class="sr-only">not connected yet</span>
          {:else}
            <span class="text-xs leading-tight tabular-nums {count === 0 ? 'text-surface-400' : 'text-surface-200'}">{fmtNum(count)}</span>
            {#if count > 0}
              <span class="mt-0.5 w-full max-w-6 rounded-t bg-primary-500 group-hover:bg-primary-400" style:height="{height(count, 104)}px"></span>
            {/if}
          {/if}
        </li>
      {/each}
    </ol>
    <div class="flex justify-between text-xs text-surface-400" aria-hidden="true">
      <span>{fmtDay(weekRange(0, now).from)}</span>
      <span>Today</span>
    </div>
  </div>
{/if}
