<script lang="ts">
  // The switch on a mailbox's detail page that stops reading it without deleting it. Posts to that page's `?/setEnabled`,
  // whose `message` or `error` the page toasts.
  import { enhance } from "$app/forms";
  import Card from "#lib/components/Card.svelte";
  import Switch from "#lib/components/Switch.svelte";
  import { fmtDate } from "#lib/format.js";

  /** When the mailbox was switched off; null while it is on. */
  let { disabledAt }: { disabledAt: string | null } = $props();

  const enabled = $derived(disabledAt === null);
  let switching = $state(false);
</script>

<Card class="flex items-center justify-between gap-4 px-4 py-3">
  <div class="flex min-w-0 flex-col gap-0.5">
    <span id="enabled-label" class="text-sm font-semibold text-surface-100">Read this mailbox</span>
    <span id="enabled-hint" class="text-xs text-surface-400">
      {#if enabled}
        Switch it off to pause it: nothing is deleted, and you can switch it back on at any time.
      {:else}
        Off since {fmtDate(disabledAt)}. Its mail is left out of the briefings. Once it is back on, the next briefing reads
        about the last day of mail, not everything that arrived in between.
      {/if}
    </span>
  </div>
  <!-- The wanted state is posted, not "toggle": a second tap before the page has reloaded cannot flip it back. -->
  <form
    method="POST"
    action="?/setEnabled"
    class="shrink-0"
    use:enhance={() => {
      switching = true;
      return async ({ update }) => {
        await update({ reset: false });
        switching = false;
      };
    }}
  >
    <input type="hidden" name="enabled" value={String(!enabled)} />
    <button
      type="submit"
      role="switch"
      aria-checked={enabled}
      aria-labelledby="enabled-label"
      aria-describedby="enabled-hint"
      disabled={switching}
      class="tap inline-flex items-center justify-center"
    >
      <Switch checked={enabled} />
    </button>
  </form>
</Card>
