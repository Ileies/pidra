<script lang="ts">
  // Layout replacement for the loopback fixture: renders a page only while its data belongs to the tab's verified profile.
  import { page } from "$app/state";
  import type { Snippet } from "svelte";
  import { retryLocalProfile, sameProfile, startProfileRuntime, subscribeProfile, type ProfileState } from "./profile-runtime.js";

  let { children }: { children: Snippet } = $props();
  let state = $state<ProfileState>({ profile: null, phase: "starting" });

  const showingCurrent = $derived(sameProfile(state.profile, page.data.profile) && !page.data.mirrorEmpty);
  $effect(() => {
    const stop = subscribeProfile((next) => (state = next));
    startProfileRuntime();
    return stop;
  });
</script>

<header class="border-b border-surface-700 p-4">
  <nav aria-label="Local fixture" class="flex flex-wrap gap-x-4 gap-y-2">
    <a href="/" class="text-primary-400">Briefings</a>
    <a href="/notes" class="text-primary-400">Notes</a>
    <span class="text-surface-400">Local test profile</span>
  </nav>
</header>

<div id="main-content" data-profile-phase={state.phase} class="p-4">
  {#if state.phase === "locked"}
    <p role="status">This tab has no verified profile. Reopen to verify the current account.</p>
    <button type="button" class="btn btn-md btn-primary" onclick={retryLocalProfile}>Reopen</button>
  {:else if showingCurrent}
    {#key state.profile?.epoch}
      {@render children()}
    {/key}
  {:else}
    <p role="status">Waiting for this account’s local copy.</p>
    <button type="button" class="btn btn-md btn-primary" onclick={retryLocalProfile}>Try again</button>
  {/if}
</div>
