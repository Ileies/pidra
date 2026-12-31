<script lang="ts">
  // `/admin`: accounts, their packages, invite and recovery links. Online-only (server load); admin accounts only
  // (`+page.server.ts` answers 404 to anyone else). A fresh link is shown once, here, and nowhere else.
  import { enhance } from "$app/forms";
  import Page from "#lib/components/Page.svelte";
  import Badge from "#lib/components/Badge.svelte";
  import Card from "#lib/components/Card.svelte";
  import ConfirmButton from "#lib/components/ConfirmButton.svelte";
  import Field from "#lib/components/Field.svelte";
  import { fmtDateTime } from "#lib/format.js";
  import { toastFormResult, toasts } from "#lib/toast.svelte.js";
  import { DEFAULT_PACKAGE, describePackage, PACKAGES } from "$pipeline/usage/packages";
  import type { ActionData, PageData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();

  $effect(() => { if (form && "message" in form) toastFormResult(form); });

  async function copy(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      toasts.success(`${what} copied.`);
    } catch {
      toasts.error("Copy failed: select the text and copy it by hand.");
    }
  }

  const stateOf = (a: PageData["accounts"][number]) =>
    a.hasPasskey ? "active" : a.invitePending ? "invited" : "no passkey";
</script>

<Page title="Accounts" size="app" class="flex flex-col gap-6">
  <h1 class="text-xl font-bold text-surface-50">Accounts</h1>

  <div class="flex flex-1 flex-col gap-6 max-w-3xl mx-auto w-full">
    {#if form && "link" in form && form.link}
      <Card as="section" class="px-4 sm:px-5 py-4 flex flex-col gap-2 border border-primary-500">
        <h2 class="text-sm font-semibold text-surface-100">
          {form.kind === "invite" ? "Invite" : "Recovery link"} for {form.email}
        </h2>
        <p class="text-xs text-surface-400">
          Shown once. Single use, valid until {fmtDateTime(form.expiresAt)}. Send it over a channel only {form.email} reads.
        </p>
        <input readonly value={form.link} class="input-base-flush w-full font-mono text-xs" onfocus={(e) => e.currentTarget.select()} />
        <button type="button" class="btn btn-md btn-primary self-start" onclick={() => copy(form.link, "Link")}>Copy link</button>
      </Card>
    {:else if form && "error" in form && form.error}
      <p class="text-sm text-error-400" role="alert">{form.error}</p>
    {/if}

    <Card as="section" class="px-4 sm:px-5 py-4 flex flex-col gap-3">
      <h2 class="text-sm font-semibold text-surface-100">Invite a reader</h2>
      <p class="text-xs text-surface-400">Creates the account (the address is taken as verified) and an invite link for it.</p>
      <form method="POST" action="?/invite" use:enhance class="flex flex-col gap-2 sm:flex-row sm:items-end">
        <Field name="email" label="E-mail" dense type="email" required autocomplete="off" inputClass="sm:w-72" />
        <label class="flex flex-col gap-1 text-xs text-surface-400">
          Package
          <select name="package" value={DEFAULT_PACKAGE} class="input-base-flush font-normal">
            {#each Object.values(PACKAGES) as pkg (pkg.id)}<option value={pkg.id}>{pkg.label}</option>{/each}
          </select>
        </label>
        <button type="submit" class="btn btn-md btn-primary">Create invite</button>
      </form>
    </Card>

    <Card as="section" class="px-4 sm:px-5 py-4 flex flex-col gap-3">
      <h2 class="text-sm font-semibold text-surface-100">Accounts ({data.accounts.length})</h2>
      <ul class="flex flex-col gap-3">
        {#each data.accounts as account (account.user)}
          <li class="flex flex-wrap items-center gap-2 text-xs text-surface-300">
            <span class="break-all text-surface-100">{account.email}</span>
            <Badge tone="muted">{account.role}</Badge>
            <Badge tone="muted">{account.status === "active" ? stateOf(account) : account.status}</Badge>
            <span class="text-surface-500">since {fmtDateTime(account.createdAt)}</span>
            {#if account.package.id !== "owner"}
              <form method="POST" action="?/package" use:enhance={() => ({ update }) => update({ reset: false })}>
                <input type="hidden" name="email" value={account.email} />
                <select
                  name="package"
                  value={account.package.id}
                  aria-label="Package of {account.email}"
                  onchange={(event) => event.currentTarget.form?.requestSubmit()}
                  class="input-base-flush font-normal text-xs"
                >
                  {#each Object.values(PACKAGES) as pkg (pkg.id)}<option value={pkg.id}>{pkg.label}</option>{/each}
                </select>
              </form>
            {/if}
            {#if account.status === "active" && account.hasPasskey}
              <form method="POST" action="?/recover" use:enhance class="ml-auto">
                <input type="hidden" name="email" value={account.email} />
                <button type="submit" class="btn btn-quiet-danger btn-bare text-xs">Recovery link</button>
              </form>
            {/if}
          </li>
        {/each}
      </ul>
      <dl class="flex flex-col gap-1 text-xs text-surface-400">
        {#each Object.values(PACKAGES) as pkg (pkg.id)}
          <div><dt class="inline text-surface-200">{pkg.label}:</dt> <dd class="inline">{describePackage(pkg)}</dd></div>
        {/each}
      </dl>
      <p class="text-xs text-surface-500">A recovery link replaces the account's passkeys and signs every session out once it is used.</p>
    </Card>

    <Card as="section" class="px-4 sm:px-5 py-4 flex flex-col gap-3">
      <h2 class="text-sm font-semibold text-surface-100">Launch list ({data.launch.emails.length})</h2>
      <p class="text-xs text-surface-400">
        Addresses left on the homepage for one email on the day PIDRA opens. PIDRA sends no mail, so copy them into your mailing
        tool, one per line. Clear the list once that email is out: the privacy policy promises it.
      </p>
      {#if data.launch.until}
        <textarea
          readonly
          rows="5"
          aria-label="Addresses on the launch list"
          value={data.launch.emails.join("\n")}
          class="input-base-flush w-full font-mono text-xs"
          onfocus={(e) => e.currentTarget.select()}
        ></textarea>
        <div class="flex flex-wrap items-center gap-3">
          <button type="button" class="btn btn-md btn-primary" onclick={() => copy(data.launch.emails.join("\n"), "Addresses")}>Copy addresses</button>
          <ConfirmButton label="Clear list" confirmLabel="Delete all addresses" action="?/clearLaunch" fields={{ until: data.launch.until }} />
        </div>
      {:else}
        <p class="text-sm text-surface-300">Nobody has signed up yet.</p>
      {/if}
    </Card>
  </div>
</Page>
