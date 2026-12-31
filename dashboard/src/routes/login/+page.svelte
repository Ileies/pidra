<script lang="ts">
  // `/login`: passkey first (`/api/auth/webauthn/*`), PIN as the fallback step (`/api/auth/pin/verify`).
  // On success navigates to the `?redirect=` target. Online-only; `+page.server.ts` sends a
  // credential-less environment to `/setup`.
  import { jsonInit } from "#lib/http.js";
  import { errMessage } from "$pipeline/util/text";
  import { page } from "$app/state";
  import { openAfterSignIn } from "#lib/openAfterSignIn.js";
  import { appLock } from "#lib/appLock.svelte.js";
  import { dev } from "$app/env";
  import { toasts } from "#lib/toast.svelte.js";
  import { startAuthentication } from "@simplewebauthn/browser";
  import type { PublicKeyCredentialRequestOptionsJSON, AuthenticationResponseJSON } from "@simplewebauthn/browser";
  import { netJson } from "#lib/offline/net.js";
  import Page from "#lib/components/Page.svelte";
  import Card from "#lib/components/Card.svelte";
  import LocalBetaAccess from "#lib/components/LocalBetaAccess.svelte";

  type Step = "passkey" | "pin";

  let step = $state<Step>("passkey");
  let busy = $state(false);
  let error = $state<string | null>(null);
  let pin = $state("");

  // Only a same-origin path: `//host` and `/\host` would turn the post-login hop into an open redirect.
  const redirectTo = $derived.by(() => {
    const raw = page.url.searchParams.get("redirect");
    return raw && /^\/(?![/\\])/.test(raw) ? raw : "/";
  });

  async function signInWithPasskey() {
    error = null;
    busy = true;
    try {
      const { options, nonce } = await netJson<{ options: PublicKeyCredentialRequestOptionsJSON; nonce: string }>(
        "/api/auth/webauthn/challenge",
        { method: "POST" },
      );
      const response: AuthenticationResponseJSON = await startAuthentication({ optionsJSON: options });
      await netJson("/api/auth/webauthn/verify", jsonInit("POST", { nonce, response }));
      step = "pin";
    } catch (err) {
      // The raw browser string stays in the console (and a dev toast): it is the only trace of why
      // the prompt ended, but "timed out or was not allowed" reads like an accusation to the reader.
      console.warn("Passkey sign-in failed:", err);
      if (dev) toasts.show(`Debug: ${errMessage(err)}`);
      const name = err instanceof Error ? err.name : "";
      error = name === "NotAllowedError" || name === "AbortError"
        ? "Passkey prompt closed. Tap to try again."
        : errMessage(err);
    } finally {
      busy = false;
    }
  }

  async function submitPin(event: SubmitEvent) {
    event.preventDefault();
    error = null;
    busy = true;
    try {
      await netJson("/api/auth/pin/verify", jsonInit("POST", { pin }));
      if (page.data.fixtureSignIn === true) {
        // Reopen only this explicitly signing-in tab. Other tabs stay pinned to their previous
        // account and the profile store fences them when the verified account changes.
        location.assign(redirectTo);
        return;
      }
      await appLock.markSignedIn(pin);
      await openAfterSignIn(redirectTo);
    } catch (err) {
      error = errMessage(err);
      pin = "";
    } finally {
      busy = false;
    }
  }
</script>

{#if page.data.fixtureBeta === true && page.url.searchParams.get("access") === "1"}
  <LocalBetaAccess />
{:else}
<Page title="Log in" size="form" class="flex flex-col items-center justify-center gap-6 min-h-[70dvh]">
  <Card class="w-full max-w-sm flex flex-col gap-5 px-6 py-8">
    <div class="flex flex-col gap-1 text-center">
      <h1 class="text-xl font-bold text-surface-50">PIDRA</h1>
      <p class="text-xs text-surface-400">
        {step === "passkey" ? "Sign in with your passkey." : "Enter your PIN."}
      </p>
    </div>

    {#if error}
      <p class="text-sm text-error-400 text-center" role="alert">{error}</p>
    {/if}

    {#if step === "passkey"}
      <button
        type="button"
        onclick={signInWithPasskey}
        disabled={busy}
        class="btn btn-lg btn-primary w-full font-medium"
      >{busy ? "Waiting for passkey…" : "Sign in with passkey"}</button>
    {:else}
      <form onsubmit={submitPin} class="flex flex-col gap-3">
        <input
          type="password"
          inputmode="numeric"
          autocomplete="one-time-code"
          pattern="[0-9]*"
          maxlength="10"
          bind:value={pin}
          placeholder="PIN"
          class="input-base-flush w-full text-center text-lg tracking-widest"
        />
        <button
          type="submit"
          disabled={busy || pin.length < 6}
          class="btn btn-lg btn-primary w-full font-medium"
        >{busy ? "Checking…" : "Continue"}</button>
      </form>
    {/if}
  </Card>
  {#if page.data.fixtureBeta === true}
    <a class="text-sm underline" href="/login?access=1">Use an invitation or recovery code</a>
  {/if}
  <nav aria-label="Legal" class="flex items-center gap-4 text-xs text-surface-400">
    <a href="/privacy" class="underline hover:text-surface-200">Privacy policy</a>
    <a href="/terms" class="underline hover:text-surface-200">Terms of service</a>
    <a href="/imprint" class="underline hover:text-surface-200">Imprint</a>
  </nav>
</Page>
{/if}
