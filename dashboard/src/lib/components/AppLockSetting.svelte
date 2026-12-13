<script lang="ts">
  // The app lock switch on `/setup`, beside the passkeys and the PIN (`$lib/appLock.svelte.ts`):
  // device-local, off by default, and flipping it takes the PIN (asked inline under the switch) so a
  // borrowed unlocked app cannot switch the lock off.
  import { appLock, GRACE_MS } from "#lib/appLock.svelte.js";
  import { handleUnlockFailure } from "#lib/appLockFailure.js";
  import { toasts } from "#lib/toast.svelte.js";
  import Card from "#lib/components/Card.svelte";
  import Switch from "#lib/components/Switch.svelte";

  let pin = $state("");
  let busy = $state(false);
  let error = $state<string | null>(null);
  let asking = $state(false);

  async function change(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    error = null;
    try {
      const result = await appLock.setEnabled(!appLock.enabled, pin);
      if (result.ok) {
        asking = false;
        toasts.show(appLock.enabled ? "App lock is on." : "App lock is off. The PIN is asked at login only.");
      } else {
        error = result.error;
        await handleUnlockFailure(result);
      }
      pin = "";
    } finally {
      busy = false;
    }
  }
</script>

<Card as="section" class="px-4 sm:px-5 py-4 flex flex-col gap-3">
  <div class="flex items-center justify-between gap-4">
    <div class="flex min-w-0 flex-col gap-1">
      <h2 id="app-lock-heading" class="text-sm font-semibold text-surface-100">App lock</h2>
      <p class="text-xs text-surface-400">
        {appLock.enabled
          ? `The PIN is asked every time the app is opened, and again when you come back after more than ${GRACE_MS / 1000} seconds away.`
          : "Off: the PIN is asked at login only. Turn on to ask for it every time the app is opened. Anyone who opens the app on this device sees your briefings while it is off."}
        Applies to this device only.
      </p>
    </div>
    <button
      type="button"
      role="switch"
      aria-checked={appLock.enabled}
      aria-labelledby="app-lock-heading"
      onclick={() => { asking = !asking; pin = ""; error = null; }}
      class="tap inline-flex shrink-0 items-center justify-center"
    >
      <Switch checked={appLock.enabled} />
    </button>
  </div>
  {#if asking}
    <form onsubmit={change} class="flex flex-col gap-2">
      <label for="lock-pin" class="text-xs text-surface-400">Enter your PIN to {appLock.enabled ? "turn the lock off" : "turn the lock on"}.</label>
      {#if error}<p class="text-sm text-error-400" role="alert">{error}</p>{/if}
      <div class="flex gap-2">
        <input
          id="lock-pin"
          type="password"
          inputmode="numeric"
          autocomplete="off"
          pattern="[0-9]*"
          maxlength="10"
          bind:value={pin}
          class="input-base-flush min-w-0 flex-1 tracking-widest"
        />
        <button type="submit" disabled={busy || pin.length < 6} class="btn btn-sm btn-primary">{busy ? "Checking…" : "Confirm"}</button>
        <button type="button" onclick={() => { asking = false; pin = ""; }} class="btn btn-sm btn-surface">Cancel</button>
      </div>
    </form>
  {/if}
</Card>
