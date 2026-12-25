<script lang="ts">
  import Play from "@lucide/svelte/icons/play";
  import { accountPackage } from "#lib/accountPackage.svelte.js";
  import { offline } from "#lib/offline/state.svelte.js";
  import { reportPlayer } from "#lib/report/player.svelte.js";

  let { date }: { date: string } = $props();
</script>

{#if accountPackage.audio && !(reportPlayer.open && reportPlayer.date === date)}
  <!-- Speaking a chapter the first time costs money and needs the server. -->
  <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
    <button
      type="button"
      disabled={offline.isOffline}
      onclick={() => reportPlayer.start(date)}
      class="btn btn-lg btn-primary"
    >
      <Play class="h-4 w-4 shrink-0" aria-hidden="true" fill="currentColor" />
      Play this briefing
    </button>
    {#if offline.isOffline}
      <span class="text-xs text-surface-400">Listening needs the connection.</span>
    {/if}
  </div>
{/if}
