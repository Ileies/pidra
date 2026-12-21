<script lang="ts">
  /**
   * The add/edit sheet of `/settings/email-accounts`, mounted fresh per opening. Adding is two
   * steps: the address alone (`?/lookup` matches it to a config in `#lib/server/mailProviders/`),
   * then that provider's instructions and a prefilled form; a provider with `access: none` gets
   * no form. A provider with `access: oauth` (Google, Microsoft) gets the handling fields and a
   * sign-in button instead of host and password: that form is a plain post to
   * `./oauth/<provider>/start`, which redirects to the provider. Editing skips straight to the form;
   * an OAuth mailbox shows who it signed in as and a Reconnect button, and keeps no host or password to edit.
   */
  import { enhance } from "$app/forms";
  import Badge from "#lib/components/Badge.svelte";
  import ConfirmButton from "#lib/components/ConfirmButton.svelte";
  import Field from "#lib/components/Field.svelte";
  import Sheet from "#lib/components/Sheet.svelte";
  import { parseMailAddress } from "#lib/mailAddress.js";
  import type { EmailAccountRow } from "#lib/server/emailAccounts.js";
  import type { MailProviderMatch } from "#lib/server/mailProviders/index.js";

  let { target, onclose }: { target: EmailAccountRow | "new"; onclose: () => void } = $props();

  const editTarget = $derived(target === "new" ? undefined : target);

  // A slow or flaky connection invited repeat clicks on Save (a prod report, 2026-09-29), and
  // every one of them ran its own `update()` with its own toast and `invalidateAll()`.
  let submitting = $state(false);

  // The sheet is a native modal `<dialog>` in the top layer, which covers the toast, so a failed
  // save is shown inside the sheet and the sheet stays open with the typed values intact.
  let formError = $state<string | null>(null);

  /** Add flow: the typed address, and its provider once `?/lookup` answered (null = address step). */
  let address = $state("");
  let provider = $state<MailProviderMatch | null>(null);
  let lookingUp = $state(false);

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

  /** Same names as `MAIL_OAUTH` in `src/ingest/mail-oauth.ts`, which cannot be imported here (it needs `node:crypto`). */
  const PROVIDER_NAMES = { google: "Google", microsoft: "Microsoft" } as const;

  /** An OAuth mailbox has no password and no host to edit. */
  const isOAuth = (a: EmailAccountRow | undefined) => !!a && a.authKind !== "password";

  /** No form to submit: the provider cannot be connected, or its sign-in is not set up on this server. */
  const noForm = $derived(!editTarget && !!provider && (provider.access === "none" || (provider.access === "oauth" && !provider.oauthConfigured)));

  const HINT = "text-xs text-surface-500";
  /** Host, address and folder fields: no autofill, no capitalisation, no spellcheck. */
  const CODE = { autocomplete: "off", autocapitalize: "none", spellcheck: "false" } as const;
</script>

{#snippet fields(a?: EmailAccountRow, preset?: MailProviderMatch, oauth = false)}
  {@const fromConfig = preset ? `Filled in from the ${preset.name} settings.` : undefined}
  <div class="flex flex-col gap-6">
    <fieldset class="flex flex-col gap-3 border-0 p-0 m-0 min-w-0">
      <legend class="mb-3 p-0 text-xs font-semibold uppercase tracking-wide text-surface-400">Account</legend>
      <Field name="label" label="Label" required value={a?.label ?? preset?.address ?? ""} placeholder="Newsletter Inbox" autocomplete="off" />
      {#if oauth}
        <!-- Editing keeps the mailbox the token was issued for; the server ignores these two on an OAuth row. -->
        {#if a}
          <input type="hidden" name="host" value={a.host} />
          <input type="hidden" name="user" value={a.user} />
        {/if}
      {:else}
        <Field name="host" label="IMAP host" mono required value={a?.host ?? preset?.host ?? ""} placeholder="imap.example.com" hint={preset?.host ? fromConfig : undefined} {...CODE} />
        <Field name="user" label="User" mono required value={a?.user ?? preset?.user ?? ""} placeholder="you@example.com" hint={preset?.user ? fromConfig : undefined} {...CODE} />
        <Field name="password" label="Password" mono type="password" autocomplete="new-password" required={!a} hint={a ? "Leave blank to keep the current one." : undefined} />
      {/if}
      <Field name="folder" label="Folder" mono value={a?.folder ?? "INBOX"} placeholder="INBOX" {...CODE} />
      <label class="tap-check text-sm text-surface-200">
        <input type="checkbox" name="isNewsAccount" checked={a?.isNewsAccount ?? false} class="h-5 w-5 shrink-0 accent-primary-500" />
        <span>Newsletter account <span class={HINT}>(skips personal classification)</span></span>
      </label>
    </fieldset>

    <fieldset class="flex flex-col gap-3 border-0 p-0 m-0 min-w-0">
      <legend class="mb-3 p-0 text-xs font-semibold uppercase tracking-wide text-surface-400">Mail handling</legend>
      <Field name="ignore" label="Ignored senders" mono hint="Comma-separated." value={a?.ignore?.join(", ") ?? ""} placeholder="newsletter@example.com" {...CODE} />
      <Field name="customInstructions" label="Custom instructions" as="textarea" rows="3" value={a?.customInstructions ?? ""} placeholder="How extraction should treat mail from this account" />
    </fieldset>
  </div>
{/snippet}

<Sheet open title={editTarget ? editTarget.label : "Add account"} {onclose}>
  {#if !editTarget && !provider}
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
    {#if provider && !editTarget}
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
    {/if}

    {#if editTarget && isOAuth(editTarget)}
      {@const kind = editTarget.authKind as "google" | "microsoft"}
      <section class="mb-6 flex flex-col gap-3" aria-label="Sign-in">
        <p class="m-0 text-sm text-surface-300">
          Signed in with {PROVIDER_NAMES[kind]} as <span class="break-all font-mono">{editTarget.user}</span>.
        </p>
        {#if editTarget.oauthError}
          <p class="m-0 rounded border border-warning-800 bg-warning-950 px-3 py-2 text-sm text-warning-400" role="alert">
            {PROVIDER_NAMES[kind]} no longer lets PIDRA read this mailbox ({editTarget.oauthError}). Its mail is skipped until you reconnect.
          </p>
        {/if}
        <form method="POST" action="/settings/email-accounts/oauth/{kind}/start" class="flex">
          <input type="hidden" name="reconnect" value={editTarget.id} />
          <button type="submit" class="btn btn-sm {editTarget.oauthError ? 'btn-primary' : 'btn-solid'}">Reconnect with {PROVIDER_NAMES[kind]}</button>
        </form>
      </section>
    {/if}

    {#key provider?.address}
      {#if provider?.access === "oauth" && provider.oauth && !editTarget}
        {#if provider.oauthConfigured}
          <!-- A plain post, no `use:enhance`: the answer is a redirect to the provider's own origin. -->
          <form id="account-form" method="POST" action="/settings/email-accounts/oauth/{provider.oauth}/start">
            <input type="hidden" name="address" value={provider.address} />
            {@render fields(undefined, provider, true)}
          </form>
        {:else}
          <p class="m-0 rounded border border-warning-800 bg-warning-950 px-3 py-2 text-sm text-warning-400" role="status">
            Signing in with {PROVIDER_NAMES[provider.oauth]} is not set up on this server yet. Whoever runs PIDRA has to register it
            with {PROVIDER_NAMES[provider.oauth]} first.
          </p>
        {/if}
      {:else if editTarget || provider?.access !== "none"}
        <form
          id="account-form"
          method="POST"
          action={editTarget ? "?/update" : "?/create"}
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
          {#if editTarget}<input type="hidden" name="id" value={editTarget.id} />{/if}
          {@render fields(editTarget, provider ?? undefined, isOAuth(editTarget))}
        </form>
      {/if}
    {/key}

    {#if editTarget}
      <div class="mt-6 flex flex-col gap-2 border-t border-surface-800 pt-4">
        <span class="text-xs font-semibold uppercase tracking-wide text-surface-400">Remove account</span>
        <p class="m-0 text-xs text-surface-500">The pipeline stops reading this mailbox.</p>
        <div class="flex"><ConfirmButton label="Delete account" action="?/delete" fields={{ id: editTarget.id }} onSuccess={onclose} /></div>
      </div>
    {/if}
  {/if}

  {#snippet footer()}
    {@const btn = "btn btn-md flex-1 sm:flex-none"}
    <div class="flex flex-col gap-3">
      {#if formError}
        <p class="m-0 break-words rounded border border-error-800 bg-error-950 px-3 py-2 text-sm text-error-400" role="alert">{formError}</p>
      {/if}
      <div class="flex gap-2 sm:justify-end">
        {#if !editTarget && provider && !noForm}
          <button type="button" onclick={changeAddress} class="{btn} btn-solid">Back</button>
        {:else}
          <button type="button" onclick={onclose} class="{btn} btn-solid">Cancel</button>
        {/if}
        {#if !editTarget && !provider}
          <button type="submit" form="lookup-form" disabled={lookingUp} class="{btn} btn-primary">{lookingUp ? "Checking…" : "Continue"}</button>
        {:else if noForm}
          <button type="button" onclick={changeAddress} class="{btn} btn-primary">Use another address</button>
        {:else if !editTarget && provider?.oauth}
          <button type="submit" form="account-form" class="{btn} btn-primary">Continue with {PROVIDER_NAMES[provider.oauth]}</button>
        {:else}
          <button type="submit" form="account-form" disabled={submitting} class="{btn} btn-primary">{submitting ? "Saving…" : editTarget ? "Save" : "Add account"}</button>
        {/if}
      </div>
    </div>
  {/snippet}
</Sheet>
