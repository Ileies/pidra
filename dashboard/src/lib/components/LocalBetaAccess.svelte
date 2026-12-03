<script lang="ts">
  // Dev-only invitation/recovery registration for the local account fixture (see routes/login).
  import { startRegistration, type PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/browser";
  import { netJson } from "#lib/offline/net.js";
  import { jsonInit } from "#lib/http.js";
  import Page from "#lib/components/Page.svelte";

  let code = $state("");
  let kind = $state<"invite"|"recovery">("invite");
  let busy = $state(false);
  let done = $state(false);
  let failed = $state(false);

  async function submit(event:SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    busy = true;
    failed = false;
    try {
      const trimmed = code.trim();
      const challenge = await netJson<{options:PublicKeyCredentialCreationOptionsJSON;nonce:string}>(
        "/api/auth/beta/challenge",jsonInit("POST",{code:trimmed,kind}),
      );
      const response = await startRegistration({optionsJSON:challenge.options});
      await netJson("/api/auth/beta/verify",jsonInit("POST",{code:trimmed,nonce:challenge.nonce,response}));
      code = "";
      done = true;
    } catch { failed = true; }
    finally { busy = false; }
  }
</script>

<Page title="Beta access" size="form" class="flex flex-col gap-4">
  <h1 class="text-xl font-semibold">Local Beta access</h1>
  {#if done}
    <p role="status">Passkey saved. Sign in with your new key.</p>
    <a class="btn btn-md btn-primary self-start" href="/login">Sign in</a>
  {:else}
    <form class="flex flex-col gap-3" onsubmit={submit}>
      <label class="flex flex-col gap-1 text-sm">
        Access method
        <select class="input-base" bind:value={kind} disabled={busy}>
          <option value="invite">Invitation</option>
          <option value="recovery">Recovery code</option>
        </select>
      </label>
      <label class="flex flex-col gap-1 text-sm">
        Code
        <input class="input-base" type="password" autocomplete="off" spellcheck="false" bind:value={code} disabled={busy} />
      </label>
      <button class="btn btn-md btn-primary" type="submit" disabled={busy || !code.trim()}>Register a passkey</button>
    </form>
    {#if failed}<p role="alert" class="text-sm text-error-400">Access request could not be completed.</p>{/if}
  {/if}
</Page>
