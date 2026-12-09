<script lang="ts">
  // Full-screen overlay of the app lock (`$lib/appLock.svelte.ts`), mounted by the root layout while
  // the app is locked or covered. Covered (app in the background) shows only the name, so the app
  // switcher preview carries no content; locked asks for the PIN.
  import { goto } from "$app/navigation";
  import type { Attachment } from "svelte/attachments";
  import { appLock } from "#lib/appLock.svelte.js";
  import { offline } from "#lib/offline/state.svelte.js";

  let pin = $state("");
  let busy = $state(false);
  let error = $state<string | null>(null);

  const focus: Attachment<HTMLInputElement> = (input) => input.focus();

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    error = null;
    try {
      const result = await appLock.unlock(pin);
      if (result.ok) return;
      pin = "";
      error = result.error;
      if (result.signedOut) {
        // The server revoked the session: same as a logout, the mirrored copy goes too.
        appLock.forget();
        await offline.clearAll().catch(() => {});
        await goto("/login", { invalidateAll: true });
      }
    } finally {
      busy = false;
    }
  }
</script>

<div
  class="fixed inset-0 z-[100] flex flex-col items-center justify-center gap-6 bg-surface-950 px-6 visible"
  role="dialog"
  aria-modal="true"
  aria-label="PIDRA is locked"
>
  <h1 class="text-xl font-bold text-surface-50">PIDRA</h1>
  {#if appLock.locked}
    <form onsubmit={submit} class="flex w-full max-w-xs flex-col gap-3">
      <p class="text-center text-xs text-surface-400">Enter your PIN to open the app.</p>
      {#if error}
        <p class="text-center text-sm text-error-400" role="alert">{error}</p>
      {/if}
      <input
        {@attach focus}
        type="password"
        inputmode="numeric"
        autocomplete="off"
        pattern="[0-9]*"
        maxlength="10"
        bind:value={pin}
        placeholder="PIN"
        aria-label="PIN"
        class="input-base-flush w-full text-center text-lg tracking-widest"
      />
      <button type="submit" disabled={busy || pin.length < 6} class="btn btn-lg btn-primary w-full font-medium">
        {busy ? "Checking…" : "Unlock"}
      </button>
    </form>
  {/if}
</div>
