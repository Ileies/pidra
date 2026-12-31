<script lang="ts">
  // `/join#<code>`: redeems an invite (first sign-in of a new account) or a recovery link (lost
  // passkey) issued with `bun run account`. The code stays in the fragment, so no server or proxy log
  // ever holds it. Registers a passkey and a PIN, then signs in (`/api/auth/join/*`, `joinAccess.ts`).
  import { onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { appLock } from "#lib/appLock.svelte.js";
  import { startRegistration } from "@simplewebauthn/browser";
  import type { PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/browser";
  import { jsonInit } from "#lib/http.js";
  import { errMessage } from "$pipeline/util/text";
  import { netJson } from "#lib/offline/net.js";
  import Page from "#lib/components/Page.svelte";
  import Card from "#lib/components/Card.svelte";
  import Field from "#lib/components/Field.svelte";

  type Kind = "invite" | "recovery";
  let code = $state("");
  let challenge = $state<{ options: PublicKeyCredentialCreationOptionsJSON; nonce: string; kind: Kind } | null>(null);
  let checking = $state(true);
  let busy = $state(false);
  let error = $state<string | null>(null);
  let done = $state<"signed-in" | "saved" | null>(null);
  let pin = $state("");
  let pinConfirm = $state("");

  // Step 1 runs as soon as the page opens, so a dead link says so before the reader types anything.
  onMount(async () => {
    code = location.hash.slice(1).trim();
    history.replaceState(null, "", location.pathname);
    if (!code) { checking = false; return; }
    try {
      challenge = await netJson("/api/auth/join/challenge", jsonInit("POST", { code }));
    } catch (err) {
      error = errMessage(err);
    } finally {
      checking = false;
    }
  });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!challenge || busy) return;
    const { kind } = challenge;
    if (pin !== pinConfirm) { error = "The PINs don't match."; return; }
    error = null;
    busy = true;
    try {
      const response = await startRegistration({ optionsJSON: challenge.options });
      const result = await netJson<{ signedIn: boolean }>(
        "/api/auth/join/verify", jsonInit("POST", { code, nonce: challenge.nonce, response, pin }),
      );
      code = "";
      done = result.signedIn ? "signed-in" : "saved";
      // A new account has nothing set up yet: the checklist first. A recovery signs an existing one back in.
      if (result.signedIn) {
        await appLock.markSignedIn(pin);
        await goto(kind === "invite" ? "/welcome" : "/", { invalidateAll: true });
      }
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      error = name === "NotAllowedError" || name === "AbortError" ? "Passkey prompt closed. Tap to try again." : errMessage(err);
      // The challenge was single use on the server, so a retry starts from the code again.
      if (name !== "NotAllowedError" && name !== "AbortError") {
        try { challenge = await netJson("/api/auth/join/challenge", jsonInit("POST", { code })); } catch { challenge = null; }
      }
    } finally {
      busy = false;
    }
  }
</script>

<Page title="Join" size="form" class="flex flex-col items-center justify-center gap-6 min-h-[70dvh]">
  <Card class="w-full max-w-sm flex flex-col gap-5 px-6 py-8">
    <div class="flex flex-col gap-1 text-center">
      <h1 class="text-xl font-bold text-surface-50">PIDRA</h1>
      <p class="text-xs text-surface-400">
        {#if challenge?.kind === "recovery"}Recover your access: a new passkey replaces the old ones.
        {:else if challenge}Welcome. Create a passkey and a PIN for your account.
        {:else}Join with your invite link.{/if}
      </p>
    </div>

    {#if error}<p class="text-sm text-error-400 text-center" role="alert">{error}</p>{/if}

    {#if checking}
      <p class="text-sm text-surface-400 text-center" role="status">Checking your link…</p>
    {:else if done === "saved"}
      <p class="text-sm text-surface-200 text-center" role="status">Passkey and PIN saved.</p>
      <a href="/login" class="btn btn-lg btn-primary w-full font-medium">Sign in</a>
    {:else if challenge}
      <form onsubmit={submit} class="flex flex-col gap-3">
        <Field label="PIN (6-10 digits)" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="10" autocomplete="new-password" bind:value={pin} />
        <Field label="Confirm PIN" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="10" autocomplete="new-password" bind:value={pinConfirm} />
        <p class="text-xs text-surface-400">Every sign-in is this passkey, then this PIN. A password manager such as Bitwarden can hold the passkey so it syncs to your devices.</p>
        <button type="submit" disabled={busy || pin.length < 6} class="btn btn-lg btn-primary w-full font-medium">
          {busy ? "Waiting for passkey…" : "Create passkey"}
        </button>
      </form>
    {:else if !error}
      <p class="text-sm text-surface-300 text-center">This page needs the link you were sent. Open it again from your message.</p>
    {/if}
  </Card>
  <nav aria-label="Legal" class="flex items-center gap-4 text-xs text-surface-400">
    <a href="/privacy" class="underline hover:text-surface-200">Privacy policy</a>
    <a href="/terms" class="underline hover:text-surface-200">Terms of service</a>
    <a href="/imprint" class="underline hover:text-surface-200">Imprint</a>
  </nav>
</Page>
