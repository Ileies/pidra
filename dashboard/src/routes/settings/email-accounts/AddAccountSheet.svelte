<script lang="ts">
  /**
   * The add sheet of `/settings/email-accounts`, mounted fresh per opening. Two steps: the address
   * alone (`?/lookup` matches it to a config in `#lib/server/mailProviders/`), then that provider's
   * instructions and a prefilled form; a provider with `access: none` gets no form. A provider with
   * `access: oauth` (Google, Microsoft) gets the handling fields and a sign-in button instead of host
   * and password: that form is a plain post to `./oauth/<provider>/start`, which redirects to the
   * provider. Changing an account later happens field by field on `[id]/+page.svelte`.
   */
  import { enhance } from "$app/forms";
  import Badge from "#lib/components/Badge.svelte";
  import Field from "#lib/components/Field.svelte";
  import Sheet from "#lib/components/Sheet.svelte";
  import { MAILBOX_KIND_INFO, PROVIDER_NAMES } from "#lib/mailbox.js";
  import { parseMailAddress } from "#lib/mailAddress.js";
  import { DEFAULT_MAILBOX_KIND, MAILBOX_KINDS, type MailboxKind } from "$pipeline/config/mailbox-kinds";
  import type { MailProviderMatch } from "#lib/server/mailProviders/index.js";

  let { onclose }: { onclose: () => void } = $props();

  // A slow or flaky connection invited repeat clicks on Save (a prod report, 2026-09-29), and
  // every one of them ran its own `update()` with its own toast and `invalidateAll()`.
  let submitting = $state(false);

  // The sheet is a native modal `<dialog>` in the top layer, which covers the toast, so a failed
  // save is shown inside the sheet and the sheet stays open with the typed values intact.
  let formError = $state<string | null>(null);

  /** The typed address, and its provider once `?/lookup` answered (null = address step). */
  let address = $state("");
  let provider = $state<MailProviderMatch | null>(null);
  let lookingUp = $state(false);
  let kind = $state<MailboxKind>(DEFAULT_MAILBOX_KIND);

  function changeAddress() {
    formError = null;
    provider = null;
  }

  const ACCESS_BADGE = {
    imap: null,
    restricted: { tone: "warning", text: "Limited" },
    oauth: null,
    none: { tone: "error", text: "Not supported" },
  } as const;

  /** No form to submit: the provider cannot be connected, or its sign-in is not set up on this server. */
  const noForm = $derived(!!provider && (provider.access === "none" || (provider.access === "oauth" && !provider.oauthConfigured)));

  const HINT = "text-xs text-surface-500";
  /** Host, address and folder fields: no autofill, no capitalisation, no spellcheck. */
  const CODE = { autocomplete: "off", autocapitalize: "none", spellcheck: "false" } as const;
</script>

{#snippet fields(preset: MailProviderMatch, oauth: boolean)}
  {@const fromConfig = `Filled in from the ${preset.name} settings.`}
  <div class="flex flex-col gap-6">
    <fieldset class="flex flex-col gap-3 border-0 p-0 m-0 min-w-0">
      <legend class="mb-3 p-0 text-xs font-semibold uppercase tracking-wide text-surface-400">Account</legend>
      <Field name="label" label="Label" required value={preset.address} placeholder="Private mail" autocomplete="off" />
      {#if !oauth}
        <Field name="host" label="IMAP host" mono required value={preset.host} placeholder="imap.example.com" hint={preset.host ? fromConfig : undefined} {...CODE} />
        <Field name="user" label="User" mono required value={preset.user} placeholder="you@example.com" hint={preset.user ? fromConfig : undefined} {...CODE} />
        <Field name="password" label="Password" mono type="password" autocomplete="new-password" required />
      {/if}
      <Field name="folder" label="Folder" mono value="INBOX" placeholder="INBOX" {...CODE} />
      <Field name="kind" label="Used for" as="select" bind:value={kind} hint={MAILBOX_KIND_INFO[kind].hint}>
        {#each MAILBOX_KINDS as option (option)}<option value={option}>{MAILBOX_KIND_INFO[option].label}</option>{/each}
      </Field>
    </fieldset>

    <fieldset class="flex flex-col gap-3 border-0 p-0 m-0 min-w-0">
      <legend class="mb-3 p-0 text-xs font-semibold uppercase tracking-wide text-surface-400">Mail handling</legend>
      <Field name="ignore" label="Ignored senders" mono hint="Comma-separated." value="" placeholder="newsletter@example.com" {...CODE} />
      <Field name="customInstructions" label="Custom instructions" as="textarea" rows="3" value="" placeholder="How extraction should treat mail from this account" />
    </fieldset>
  </div>
{/snippet}

<Sheet open title="Add account" {onclose}>
  {#if !provider}
    <form
      id="lookup-form"
      method="POST"
      action="?/lookup"
      novalidate
      class="flex flex-col gap-3"
      use:enhance={({ cancel }) => {
        formError = null;
        if (!parseMailAddress(address)) {
          formError = "Enter a valid email address, like you@example.com.";
          cancel();
          return;
        }
        lookingUp = true;
        // No `update()`: the lookup must not land in `form` (it would toast) or invalidate the list.
        return async ({ result }) => {
          lookingUp = false;
          if (result.type === "success") provider = result.data?.provider as MailProviderMatch;
          else if (result.type === "failure") formError = (result.data?.error as string | undefined) ?? "Could not check the address.";
          else formError = "Could not check the address. Try again.";
        };
      }}
    >
      <p class="m-0 text-sm text-surface-300">
        Which address should PIDRA read? The next step shows how to connect it with your provider.
      </p>
      <Field name="address" label="Email address" type="email" mono required bind:value={address} placeholder="you@example.com" autocomplete="email" inputmode="email" autocapitalize="none" spellcheck="false" />
    </form>
  {:else}
    {@const badge = ACCESS_BADGE[provider.access]}
    <section class="mb-6 flex flex-col gap-3" aria-label="Connection instructions">
      <div class="flex items-start justify-between gap-3">
        <div class="flex min-w-0 flex-col gap-1">
          <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
            <strong class="break-words text-base text-surface-100">{provider.name}</strong>
            {#if badge}<Badge tone={badge.tone}>{badge.text}</Badge>{/if}
          </div>
          <span class="break-all font-mono text-xs text-surface-300">{provider.address}</span>
          {#if provider.matchedBy === "mx"}<span class={HINT}>Recognised from the domain's mail server.</span>{/if}
        </div>
        <button type="button" onclick={changeAddress} class="btn btn-sm btn-ghost shrink-0">Change</button>
      </div>
      <!-- Sanitised server-side by `renderMarkdown`; the source is a config file in the repo. -->
      <article class="report-body text-sm max-w-none min-w-0 rounded border border-surface-800 bg-surface-900 px-4 py-3 [&_ol]:list-decimal [&_ul]:list-disc">{@html provider.instructionsHtml}</article>
    </section>

    {#key provider.address}
      {#if provider.access === "oauth" && provider.oauth}
        {#if provider.oauthConfigured}
          <!-- A plain post, no `use:enhance`: the answer is a redirect to the provider's own origin. -->
          <form id="account-form" method="POST" action="/settings/email-accounts/oauth/{provider.oauth}/start">
            <input type="hidden" name="address" value={provider.address} />
            {@render fields(provider, true)}
          </form>
        {:else}
          <p class="m-0 rounded border border-warning-800 bg-warning-950 px-3 py-2 text-sm text-warning-400" role="status">
            Signing in with {PROVIDER_NAMES[provider.oauth]} is not set up on this server yet. Whoever runs PIDRA has to register it
            with {PROVIDER_NAMES[provider.oauth]} first.
          </p>
        {/if}
      {:else if provider.access !== "none"}
        <form
          id="account-form"
          method="POST"
          action="?/create"
          use:enhance={() => {
            submitting = true;
            formError = null;
            return async ({ update, result }) => {
              try {
                if (result.type === "success") onclose();
                else if (result.type === "failure") formError = (result.data?.error as string | undefined) ?? "Could not save the account.";
                await update();
              } finally {
                submitting = false;
              }
            };
          }}
        >
          {@render fields(provider, false)}
        </form>
      {/if}
    {/key}
  {/if}

  {#snippet footer()}
    {@const btn = "btn btn-md flex-1 sm:flex-none"}
    <div class="flex flex-col gap-3">
      {#if formError}
        <p class="m-0 break-words rounded border border-error-800 bg-error-950 px-3 py-2 text-sm text-error-400" role="alert">{formError}</p>
      {/if}
      <div class="flex gap-2 sm:justify-end">
        {#if provider && !noForm}
          <button type="button" onclick={changeAddress} class="{btn} btn-solid">Back</button>
        {:else}
          <button type="button" onclick={onclose} class="{btn} btn-solid">Cancel</button>
        {/if}
        {#if !provider}
          <button type="submit" form="lookup-form" disabled={lookingUp} class="{btn} btn-primary">{lookingUp ? "Checking…" : "Continue"}</button>
        {:else if noForm}
          <button type="button" onclick={changeAddress} class="{btn} btn-primary">Use another address</button>
        {:else if provider.oauth}
          <button type="submit" form="account-form" class="{btn} btn-primary">Continue with {PROVIDER_NAMES[provider.oauth]}</button>
        {:else}
          <button type="submit" form="account-form" disabled={submitting} class="{btn} btn-primary">{submitting ? "Saving…" : "Add account"}</button>
        {/if}
      </div>
    </div>
  {/snippet}
</Sheet>
