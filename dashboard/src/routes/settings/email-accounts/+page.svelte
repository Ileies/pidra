<script lang="ts">
  // `/settings/email-accounts` (online-only): card list of live IMAP accounts; `AccountSheet`
  // serves add and edit. Actions are in `+page.server.ts`.
  import Pencil from "@lucide/svelte/icons/pencil";
  import Plus from "@lucide/svelte/icons/plus";
  import Server from "@lucide/svelte/icons/server";
  import { setPageContext } from "#lib/assistant/state.svelte.js";
  import { focusFrom } from "#lib/assistant/pageContext.js";
  import Page from "#lib/components/Page.svelte";
  import Badge from "#lib/components/Badge.svelte";
  import Card from "#lib/components/Card.svelte";
  import EmptyState from "#lib/components/EmptyState.svelte";
  import { untrack } from "svelte";
  import { replaceState } from "$app/navigation";
  import { page } from "$app/state";
  import { toastFormResult, toasts } from "#lib/toast.svelte.js";
  import type { EmailAccountRow } from "#lib/server/emailAccounts.js";
  import AccountSheet from "./AccountSheet.svelte";
  import type { PageData, ActionData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();

  $effect(() => toastFormResult(form));

  // The callback of a Google or Microsoft sign-in lands here with `?oauth=<code>`: say how it went once, then drop the param.
  $effect(() => {
    if (page.url.searchParams.get("oauth") === null) return;
    const notice = data.oauthNotice;
    if (notice) untrack(() => (notice.ok ? toasts.success(notice.text) : toasts.error(notice.text)));
    const url = new URL(page.url.href);
    url.searchParams.delete("oauth");
    replaceState(url, page.state);
  });

  /** Same names as `MAIL_OAUTH` in `src/ingest/mail-oauth.ts`, which cannot be imported here (it needs `node:crypto`). */
  const PROVIDER_NAMES = { google: "Google", microsoft: "Microsoft" } as const;

  $effect(() => {
    setPageContext({
      surface: "global",
      route: "/settings/email-accounts",
      digest: `Email accounts: ${data.accounts.length} configured for the daily pipeline and the Context Builder.`,
      focus: focusFrom(data.accounts, "email_account", (a) => ({ id: a.id, label: `${a.label} (${a.user})` })),
    });
  });

  /** One sheet serves both "Add account" and editing a card - `null` when closed. */
  let target = $state<EmailAccountRow | "new" | null>(null);

  function openSheet(next: EmailAccountRow | "new") {
    target = next;
  }

  function closeSheet() {
    target = null;
  }

  /** The settings that differ from the defaults, as label/value pairs for a card. */
  function details(a: EmailAccountRow): [string, string][] {
    const rows: [string, string][] = [];
    if (a.folder !== "INBOX") rows.push(["Folder", a.folder]);
    if (a.ignore?.length) rows.push(["Ignores", a.ignore.join(", ")]);
    return rows;
  }
</script>

<Page title="Email accounts" size="app" class="flex flex-col gap-5">
  <div class="flex flex-col gap-2">
    <div class="flex items-center justify-between gap-3">
      <h1 class="flex min-w-0 items-center gap-2 text-xl font-bold text-surface-50">
        Email accounts <Badge tone="muted">{data.accounts.length}</Badge>
      </h1>
      <button
        type="button"
        onclick={() => openSheet("new")}
        class="btn btn-md btn-primary shrink-0"
      ><Plus class="h-4 w-4" aria-hidden="true" />Add account</button>
    </div>
    <p class="text-xs text-surface-400 max-w-prose">
      Mailboxes the daily pipeline and the Context Builder read from, over IMAP. A saved password
      or sign-in token is never shown again.
    </p>
  </div>

  {#if data.accounts.length === 0}
    <EmptyState title="No email accounts configured." hint="Add one - the pipeline has nothing to ingest until it does." />
  {:else}
    <ul class="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 items-start gap-3">
      {#each data.accounts as account (account.id)}
        {@const rows = details(account)}
        <Card as="li" class="flex flex-col gap-3 p-4">
          <div class="flex items-start justify-between gap-3">
            <div class="flex min-w-0 flex-col gap-1">
              <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
                <strong class="break-words text-base text-surface-100">{account.label}</strong>
                {#if account.isNewsAccount}<Badge tone="muted">Newsletter</Badge>{/if}
                {#if account.authKind !== "password"}<Badge tone="muted">{PROVIDER_NAMES[account.authKind]}</Badge>{/if}
                {#if account.oauthError}<Badge tone="warning">Reconnect needed</Badge>{/if}
              </div>
              <span class="break-all font-mono text-xs text-surface-300">{account.user}</span>
              <span class="flex items-center gap-1.5 text-xs text-surface-400">
                <Server class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span class="break-all font-mono">{account.host}</span>
              </span>
            </div>
            <button
              type="button"
              onclick={() => openSheet(account)}
              aria-label="Edit {account.label}"
              class="btn btn-sm btn-ghost shrink-0"
            ><Pencil class="h-3.5 w-3.5" aria-hidden="true" />Edit</button>
          </div>

          {#if rows.length || account.customInstructions || account.oauthError}
            <div class="flex flex-col gap-2 border-t border-surface-800 pt-3 text-xs">
              {#if account.oauthError && account.authKind !== "password"}
                <!-- A plain post: the answer is a redirect to the provider's own origin. -->
                <form method="POST" action="/settings/email-accounts/oauth/{account.authKind}/start" class="flex flex-wrap items-center justify-between gap-2">
                  <input type="hidden" name="reconnect" value={account.id} />
                  <p class="m-0 min-w-0 text-warning-400">{PROVIDER_NAMES[account.authKind]} no longer lets PIDRA read this mailbox. Its mail is skipped until you reconnect.</p>
                  <button type="submit" class="btn btn-sm btn-primary shrink-0">Reconnect</button>
                </form>
              {/if}
              {#if rows.length}
                <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                  {#each rows as [name, value] (name)}
                    <dt class="text-surface-500">{name}</dt>
                    <dd class="m-0 break-words font-mono text-surface-300">{value}</dd>
                  {/each}
                </dl>
              {/if}
              {#if account.customInstructions}
                <p class="m-0 line-clamp-3 whitespace-pre-wrap break-words text-surface-400">{account.customInstructions}</p>
              {/if}
            </div>
          {/if}
        </Card>
      {/each}
    </ul>
  {/if}
</Page>

<!-- Keyed so every opening starts clean: no address, provider or error left from the last one. -->
{#if target !== null}
  {#key target}
    <AccountSheet {target} onclose={closeSheet} />
  {/key}
{/if}
