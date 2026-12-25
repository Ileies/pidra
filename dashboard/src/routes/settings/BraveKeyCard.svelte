<script lang="ts">
  /**
   * The "News search" card on `/settings`: the account's own Brave API key, without which its briefing
   * has no news. Talks to `/api/settings/brave-key` itself; the stored key never comes back to the page.
   */
  import { onMount } from "svelte";
  import Card from "#lib/components/Card.svelte";
  import { jsonInit } from "#lib/http.js";
  import { netJson } from "#lib/offline/net.js";
  import { offline } from "#lib/offline/state.svelte.js";
  import { toasts } from "#lib/toast.svelte.js";
  import { errMessage } from "$pipeline/util/text";

  /** null until loaded; the fields stay disabled while it is, for example offline. */
  let stored = $state<boolean | null>(null);
  let key = $state("");
  let saving = $state(false);
  const disabled = $derived(stored === null || saving || offline.isOffline);

  onMount(async () => {
    try {
      stored = (await netJson<{ stored: boolean }>("/api/settings/brave-key")).stored;
    } catch {
      // Offline or slow: the field stays disabled.
    }
  });

  async function save(value: string) {
    saving = true;
    try {
      stored = (await netJson<{ stored: boolean }>("/api/settings/brave-key", jsonInit("PUT", { key: value }))).stored;
      key = "";
      toasts.success(stored ? "Brave API key saved. News starts with the next briefing." : "Brave API key removed. Briefings come without news.");
    } catch (err) {
      toasts.error(errMessage(err));
    } finally {
      saving = false;
    }
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (key.trim()) void save(key);
  }
</script>

<Card as="section" class="px-4 sm:px-5 py-4">
  <form onsubmit={submit} class="flex flex-col gap-4">
    <div class="flex flex-col gap-1">
      <h2 class="text-sm font-semibold text-surface-100">News search</h2>
      <p class="text-xs text-surface-400">
        The news in your briefing is found with your own Brave Search API key, on your Brave plan. Without a key
        your briefing has no news. Get one at
        <a href="https://brave.com/search/api/" target="_blank" rel="noopener noreferrer" class="underline underline-offset-2 hover:text-surface-200">brave.com/search/api</a>.
      </p>
    </div>

    <div class="flex flex-col gap-1">
      <label for="brave-key" class="text-sm font-semibold text-surface-100">Brave API key</label>
      <input
        id="brave-key"
        type="password"
        bind:value={key}
        {disabled}
        maxlength="200"
        autocomplete="off"
        spellcheck="false"
        placeholder={stored ? "Stored. Enter a new key to replace it." : ""}
        class="input-base-flush font-normal disabled:opacity-50"
      />
    </div>

    <div class="flex items-center gap-3">
      <button type="submit" disabled={disabled || !key.trim()} class="btn btn-sm btn-primary disabled:opacity-50">Save</button>
      {#if stored}
        <button type="button" {disabled} onclick={() => save("")} class="btn btn-sm btn-ghost disabled:opacity-50">Remove key</button>
      {/if}
      {#if offline.isOffline}<p class="text-xs text-surface-400">Needs the connection to change.</p>{/if}
    </div>
  </form>
</Card>
