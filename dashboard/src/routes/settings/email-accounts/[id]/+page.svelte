<script lang="ts">
  // `/settings/email-accounts/[id]` (online-only): one mailbox to read, not a form. Its health, how much mail it brings and who
  // from, then its settings, each changed on its own through `EditableField` and `?/update`. Actions are in `+page.server.ts`.
  import { enhance } from "$app/forms";
  import { setPageContext } from "#lib/assistant/state.svelte.js";
  import Page from "#lib/components/Page.svelte";
  import Badge from "#lib/components/Badge.svelte";
  import Card from "#lib/components/Card.svelte";
  import ConfirmButton from "#lib/components/ConfirmButton.svelte";
  import DataTable from "#lib/components/DataTable.svelte";
  import EditableField from "#lib/components/EditableField.svelte";
  import StatCard from "#lib/components/StatCard.svelte";
  import Switch from "#lib/components/Switch.svelte";
  import type { Column } from "#lib/components/table.js";
  import { fmtAgo, fmtDate, fmtDateTime, fmtNum, fmtPct, fmtRate } from "#lib/format.js";
  import { CHART_WEEKS, PROVIDER_NAMES, STATUS } from "#lib/mailbox.js";
  import { FAILURE_TEXT } from "#lib/pipeline.js";
  import { toastFormResult, toasts } from "#lib/toast.svelte.js";
  import WeekBars from "../WeekBars.svelte";
  import type { ActionData, PageData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();

  $effect(() => toastFormResult(form));

  const account = $derived(data.account);
  const activity = $derived(data.activity);
  const month = $derived(activity.periods["4w"]);
  const provider = $derived(account.authKind === "password" ? null : account.authKind);

  type Sender = PageData["senders"][number];

  $effect(() => {
    setPageContext({
      surface: "global",
      route: `/settings/email-accounts/${account.id}`,
      digest: `Email account "${account.label}" (${account.user}): ${STATUS[activity.status].label.toLowerCase()}, ${fmtRate(month.perWeek)} mails a week over the last 4 weeks, ${month.used} of ${month.received} used in briefings.`,
      focus: [{ kind: "email_account", id: account.id, label: account.label }],
    });
  });

  const stats = $derived<[string, string, string][]>([
    [
      "Mails per week",
      fmtRate(month.perWeek),
      month.perWeek === null
        ? "Shown after the first full week"
        : // No-break spaces, so the narrow card never splits a period from its figure.
          `Last 4 weeks. 12\u00a0weeks:\u00a0${fmtRate(activity.periods["12w"].perWeek)}, 1\u00a0year:\u00a0${fmtRate(activity.periods["1y"].perWeek)}`,
    ],
    ["Used in briefings", fmtPct(month.received > 0 ? month.used / month.received : null), `${fmtNum(month.used)} of ${fmtNum(month.received)} mails, last 4 weeks`],
    ["Last mail", fmtAgo(activity.lastMailAt), activity.lastMailAt ? fmtDateTime(activity.lastMailAt) : "Nothing has arrived yet"],
    ["Mails so far", fmtNum(activity.total), `Since ${fmtDate(activity.since)}`],
    ["Discarded on arrival", fmtNum(activity.periods["1y"].dropped), "Ignored sender, copy of an RSS feed or empty, last year"],
  ]);

  const SECTION = "text-base font-semibold text-surface-50";
  const ROWS = "flex flex-col divide-y divide-surface-800 px-4 py-1";
  /** Host, address and folder fields: no autofill, no capitalisation, no spellcheck. */
  const CODE = { autocomplete: "off", autocapitalize: "none", spellcheck: "false" } as const;

  let switching = $state(false);
</script>

{#snippet reconnect(kind: "google" | "microsoft", tone: string)}
  <!-- A plain post: the answer is a redirect to the provider's own origin. -->
  <form method="POST" action="/settings/email-accounts/oauth/{kind}/start" class="shrink-0">
    <input type="hidden" name="reconnect" value={account.id} />
    <button type="submit" class="btn btn-sm {tone}">Reconnect with {PROVIDER_NAMES[kind]}</button>
  </form>
{/snippet}

{#snippet fixed(label: string, value: string)}
  <div class="flex flex-col gap-0.5 py-3">
    <span class="text-xs text-surface-400">{label}</span>
    <span class="break-all font-mono text-sm text-surface-100">{value}</span>
  </div>
{/snippet}

{#snippet passwordValue()}
  <span class="text-sm text-surface-100">Saved, never shown</span>
{/snippet}

{#snippet ignoredValue()}
  {#if account.ignore?.length}
    <ul class="flex flex-col gap-0.5">
      {#each account.ignore as sender, index (index)}<li class="break-all font-mono text-sm text-surface-100">{sender}</li>{/each}
    </ul>
  {:else}
    <span class="text-sm text-surface-400">Nobody</span>
  {/if}
{/snippet}

{#snippet senderCell(sender: Sender)}
  <!-- A sender whose mail was always discarded has no deliveries to show. -->
  {#if sender.stored}
    <a href="/sources/{encodeURIComponent(sender.name)}" class="break-all">{sender.name}</a>
  {:else}
    <span class="break-all text-surface-300">{sender.name}</span>
  {/if}
{/snippet}

<Page title={account.label} size="app" class="flex flex-col gap-6">
  <header class="flex min-w-0 flex-col gap-1">
    <a href="/settings/email-accounts" class="self-start text-xs text-surface-400 hover:text-surface-200 no-underline">← Email accounts</a>
    <div class="flex flex-wrap items-center gap-2">
      <h1 class="break-words text-xl font-bold text-surface-50">{account.label}</h1>
      <Badge tone={STATUS[activity.status].tone}>{STATUS[activity.status].label}</Badge>
      {#if account.isNewsAccount}<Badge tone="muted">Newsletter</Badge>{/if}
    </div>
    <p class="text-xs text-surface-400">
      {activity.lastOkAt ? `Last read ${fmtAgo(activity.lastOkAt)}` : "Not read yet"}
      · connected {fmtDate(account.createdAt)}
      · settings changed {fmtDate(account.updatedAt)}
    </p>
  </header>

  {#if activity.status === "reconnect" && provider}
    <Card tone="warning" role="alert" class="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <p class="m-0 min-w-0 text-sm text-warning-400">
        {PROVIDER_NAMES[provider]} no longer lets PIDRA read this mailbox ({account.oauthError}). Its mail is skipped until you reconnect.
      </p>
      {@render reconnect(provider, "btn-primary")}
    </Card>
  {:else if activity.status === "failed" && activity.failure}
    <Card tone="error" role="alert" class="flex flex-col gap-1 px-4 py-3 text-sm text-error-400">
      <p class="m-0">
        <span class="break-all">{account.host}</span> {FAILURE_TEXT[activity.failure.kind]} when the briefing run tried to read this mailbox {fmtAgo(activity.lastAttemptAt)}.
        Its mail is missing from the briefings until a run gets through.
        {#if activity.failure.kind === "auth" && !provider}Check the user and the password below.{/if}
      </p>
      {#if activity.failure.detail}<p class="m-0 break-words font-mono text-xs">{activity.failure.detail}</p>{/if}
    </Card>
  {:else if activity.status === "changed"}
    <p class="m-0 text-xs text-surface-400">
      The last read failed {fmtAgo(activity.lastAttemptAt)}, before the latest change. The next briefing run tries again.
    </p>
  {/if}

  <section aria-label="Activity" class="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
    {#each stats as [statLabel, value, hint] (statLabel)}
      <StatCard label={statLabel} {value} {hint} />
    {/each}
  </section>

  <div class="grid items-start gap-6 lg:grid-cols-2">
    <div class="flex min-w-0 flex-col gap-6">
      <section class="flex flex-col gap-2">
        <h2 class={SECTION}>Connection</h2>
        <Card class={ROWS}>
          <EditableField name="label" label="Label" value={account.label} control={{ required: true, autocomplete: "off" }} />
          {#if provider}
            {@render fixed("User", account.user)}
            {@render fixed("IMAP host", account.host)}
            <div class="flex flex-wrap items-center justify-between gap-3 py-3">
              <div class="flex min-w-0 flex-col gap-0.5">
                <span class="text-xs text-surface-400">Sign-in</span>
                <span class="text-sm text-surface-100">Signed in with {PROVIDER_NAMES[provider]}</span>
              </div>
              {#if activity.status !== "reconnect"}{@render reconnect(provider, "btn-ghost")}{/if}
            </div>
          {:else}
            <EditableField
              name="user" label="User" value={account.user} mono
              editHint="The statistics on this page belong to this login, so a different one starts them over."
              control={{ required: true, ...CODE }}
            />
            <EditableField name="host" label="IMAP host" value={account.host} mono control={{ required: true, placeholder: "imap.example.com", ...CODE }} />
            <EditableField
              name="password" label="Password" display={passwordValue} mono editHint="Replaces the saved one."
              control={{ type: "password", required: true, autocomplete: "new-password" }}
            />
          {/if}
          <EditableField name="folder" label="Folder" value={account.folder} mono control={{ placeholder: "INBOX", ...CODE }} />
        </Card>
      </section>

      <section class="flex flex-col gap-2">
        <h2 class={SECTION}>Mail handling</h2>
        <Card class={ROWS}>
          <div class="flex items-center justify-between gap-3 py-3">
            <div class="flex min-w-0 flex-col gap-0.5">
              <span id="news-label" class="text-sm text-surface-100">Newsletter account</span>
              <span class="text-xs text-surface-500">Newsletters in it are read story by story. Off, every mail counts as personal.</span>
            </div>
            <form
              method="POST"
              action="?/update"
              class="shrink-0"
              use:enhance={() => {
                switching = true;
                return async ({ update }) => {
                  await update({ reset: false });
                  switching = false;
                };
              }}
            >
              <input type="hidden" name="isNewsAccount" value={String(!account.isNewsAccount)} />
              <button
                type="submit" role="switch" aria-checked={account.isNewsAccount} aria-labelledby="news-label" disabled={switching}
                class="tap inline-flex items-center justify-center disabled:opacity-50"
              ><Switch checked={account.isNewsAccount} /></button>
            </form>
          </div>
          <EditableField
            name="ignore" label="Ignored senders" value={account.ignore?.join("\n") ?? ""} display={ignoredValue} mono
            editHint="One address per line. Their mail is discarded on arrival."
            control={{ as: "textarea", rows: "4", placeholder: "newsletter@example.com", ...CODE }}
          />
          <EditableField
            name="customInstructions" label="Custom instructions" value={account.customInstructions ?? ""} empty="None"
            editHint="How extraction should treat mail from this account."
            control={{ as: "textarea", rows: "8" }}
          />
        </Card>
      </section>
    </div>

    <div class="flex min-w-0 flex-col gap-6">
      <section class="flex flex-col gap-2">
        <h2 class={SECTION}>Mails per week, last {CHART_WEEKS} weeks</h2>
        <Card class="px-4 py-3"><WeekBars weeks={activity.weeks} /></Card>
      </section>

      <section class="flex flex-col gap-2">
        <h2 class={SECTION}>Most mail from, last {CHART_WEEKS} weeks</h2>
        <DataTable
          rows={data.senders}
          key={(sender) => sender.name}
          mode="scroll"
          caption="Senders with the most mail in this mailbox"
          emptyTitle="No mail in this time."
          columns={[
            { key: "name", header: account.isNewsAccount ? "Newsletter or sender" : "Sender", cell: senderCell },
            { key: "received", header: "Mails", align: "right", value: (s) => fmtNum(s.received), class: "tabular-nums" },
            { key: "used", header: "Used", align: "right", value: (s) => fmtNum(s.used), class: "tabular-nums text-surface-300" },
          ] as Column<Sender>[]}
        />
      </section>
    </div>
  </div>

  <!-- Destructive and rare, so it lives apart from the page's everyday controls. -->
  <section class="flex flex-col gap-3 border-t border-surface-800 pt-4 sm:flex-row sm:items-center sm:justify-between">
    <p class="m-0 text-xs text-surface-400">Deleting stops the pipeline from reading this mailbox. Mail it already read and past reports stay.</p>
    <div class="shrink-0">
      <ConfirmButton label="Delete account" action="?/delete" onSuccess={() => toasts.success("Account deleted.")} />
    </div>
  </section>
</Page>
