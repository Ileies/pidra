<script lang="ts">
  // `/settings/email-accounts` (online-only): the mailboxes as a table with their health and mail volume. "Details" opens
  // `[id]/`, where the settings are read and changed; `AddAccountSheet` adds one. Data and actions are in `+page.server.ts`.
  import Plus from "@lucide/svelte/icons/plus";
  import { setPageContext } from "#lib/assistant/state.svelte.js";
  import { focusFrom } from "#lib/assistant/pageContext.js";
  import Page from "#lib/components/Page.svelte";
  import Badge from "#lib/components/Badge.svelte";
  import DataTable from "#lib/components/DataTable.svelte";
  import Segmented from "#lib/components/Segmented.svelte";
  import type { Column } from "#lib/components/table.js";
  import { fmtAgo, fmtDate, fmtNum, fmtPct, fmtRate } from "#lib/format.js";
  import { CHART_WEEKS, MAILBOX_KIND_INFO, needsAttention, PERIODS, PROVIDER_NAMES, STATUS, type MailboxActivity, type PeriodKey } from "#lib/mailbox.js";
  import { FAILURE_TEXT } from "#lib/pipeline.js";
  import { takeSearchParam } from "#lib/takeSearchParam.svelte.js";
  import { toastFormResult, toasts } from "#lib/toast.svelte.js";
  import AddAccountSheet from "./AddAccountSheet.svelte";
  import WeekBars from "./WeekBars.svelte";
  import type { PageData, ActionData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();

  $effect(() => toastFormResult(form));

  // The callback of a Google or Microsoft sign-in lands here with `?oauth=<code>`: say how it went once, then drop the param.
  takeSearchParam("oauth", () => {
    const notice = data.oauthNotice;
    if (notice?.ok) toasts.success(notice.text);
    else if (notice) toasts.error(notice.text);
  });

  let adding = $state(false);
  let period = $state<PeriodKey>("4w");

  type Row = PageData["accounts"][number] & { activity: MailboxActivity };

  /** What needs the reader first, then the busiest mailbox first. */
  const rows = $derived(
    data.accounts
      .map((account): Row => ({ ...account, activity: data.activity[account.id] }))
      .sort((a, b) =>
        Number(needsAttention(b.activity.status)) - Number(needsAttention(a.activity.status)) ||
        (b.activity.periods[period].perWeek ?? -1) - (a.activity.periods[period].perWeek ?? -1)),
  );
  const broken = $derived(rows.filter((row) => needsAttention(row.activity.status)).length);
  const totalPerWeek = $derived(rows.reduce((sum, row) => sum + (row.activity.periods[period].perWeek ?? 0), 0));

  $effect(() => {
    setPageContext({
      surface: "global",
      route: "/settings/email-accounts",
      digest: `Email accounts: ${data.accounts.length} configured for the daily pipeline and the Context Builder, ${broken} not readable right now, about ${fmtRate(totalPerWeek)} mails a week in all.`,
      focus: focusFrom(rows, "email_account", (a) => ({ id: a.id, label: `${a.label} (${a.user})` })),
    });
  });

  /** The line under the status: when it was last read, and why not since. */
  function statusNote({ status, failure, lastOkAt }: MailboxActivity): string {
    if (status === "unread" || status === "changed") return "The next briefing run reads it";
    if (status === "working") return `Read ${fmtAgo(lastOkAt)}`;
    const read = lastOkAt ? `last read ${fmtAgo(lastOkAt)}` : "never read";
    return status === "failed" && failure ? `Server ${FAILURE_TEXT[failure.kind]}, ${read}` : `Mail is skipped, ${read}`;
  }
</script>

{#snippet accountCell(row: Row)}
  <span class="flex min-w-0 flex-col gap-0.5">
    <span class="flex flex-wrap items-center gap-x-2 gap-y-1">
      <a href="/settings/email-accounts/{row.id}" class="break-words font-medium text-surface-100">{row.label}</a>
      {#if MAILBOX_KIND_INFO[row.kind].badge}<Badge tone="muted">{MAILBOX_KIND_INFO[row.kind].badge}</Badge>{/if}
      {#if row.authKind !== "password"}<Badge tone="muted">{PROVIDER_NAMES[row.authKind]}</Badge>{/if}
    </span>
    {#if row.user !== row.label}<span class="break-all font-mono text-xs text-surface-400">{row.user}</span>{/if}
  </span>
{/snippet}

{#snippet statusCell(row: Row)}
  {@const status = STATUS[row.activity.status]}
  <span class="inline-flex flex-col items-end gap-1 md:items-start">
    <Badge tone={status.tone}>{status.label}</Badge>
    <span class="text-xs text-surface-400">{statusNote(row.activity)}</span>
  </span>
{/snippet}

{#snippet rateCell(row: Row)}
  {@const stats = row.activity.periods[period]}
  {#if stats.perWeek === null}
    <span class="text-xs text-surface-400" title="An average needs a full week of mail">{fmtNum(stats.received)} so far</span>
  {:else}
    <span class="tabular-nums text-surface-100" title="{fmtNum(stats.received)} mails since {fmtDate(row.activity.since)}, within the last {PERIODS.find((p) => p.key === period)?.label}">{fmtRate(stats.perWeek)}</span>
  {/if}
{/snippet}

{#snippet trendCell(row: Row)}
  <WeekBars weeks={row.activity.weeks} mini />
{/snippet}

{#snippet usedCell(row: Row)}
  {@const stats = row.activity.periods[period]}
  <span class="tabular-nums" title="{fmtNum(stats.used)} of {fmtNum(stats.received)} mails">
    {fmtPct(stats.received > 0 ? stats.used / stats.received : null)}
  </span>
{/snippet}

{#snippet actionCell(row: Row)}
  <span class="inline-flex flex-wrap items-center justify-end gap-2">
    {#if row.activity.status === "reconnect"}
      <!-- A plain post: the answer is a redirect to the provider's own origin. -->
      <form method="POST" action="/settings/email-accounts/oauth/{row.authKind}/start">
        <input type="hidden" name="reconnect" value={row.id} />
        <button type="submit" class="btn btn-sm btn-primary">Reconnect</button>
      </form>
    {/if}
    <a href="/settings/email-accounts/{row.id}" aria-label="Details of {row.label}" class="btn btn-sm btn-ghost">Details</a>
  </span>
{/snippet}

<Page title="Email accounts" size="app" class="flex flex-col gap-5">
  <div class="flex flex-col gap-2">
    <div class="flex items-center justify-between gap-3">
      <h1 class="flex min-w-0 items-center gap-2 text-xl font-bold text-surface-50">
        Email accounts <Badge tone="muted">{data.accounts.length}</Badge>
      </h1>
      <button
        type="button"
        onclick={() => (adding = true)}
        class="btn btn-md btn-primary shrink-0"
      ><Plus class="h-4 w-4" aria-hidden="true" />Add account</button>
    </div>
    <p class="text-xs text-surface-400 max-w-prose">
      Mailboxes the daily pipeline and the Context Builder read from, over IMAP. A saved password
      or sign-in token is never shown again.
    </p>
  </div>

  {#if rows.length > 0}
    <div class="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-surface-400">
      <span id="period-label">Average over the last</span>
      <div role="group" aria-labelledby="period-label" class="w-full sm:w-80">
        <Segmented options={[...PERIODS]} bind:value={period} />
      </div>
      <span class="sm:ml-auto"><span class="font-medium tabular-nums text-surface-100">{fmtRate(totalPerWeek)}</span> mails a week in all</span>
    </div>
  {/if}

  <DataTable
    {rows}
    key={(row) => row.id}
    mode="cards"
    caption="Email accounts"
    emptyTitle="No email accounts configured."
    emptyHint="Add one: the pipeline has no mail to read until you do."
    columns={[
      { key: "account", header: "Account", card: "title", cell: accountCell },
      { key: "status", header: "Status", card: "row", cell: statusCell },
      { key: "rate", header: "Mails / week", align: "right", card: "row", cell: rateCell },
      { key: "trend", header: `Last ${CHART_WEEKS} weeks`, showAt: "lg", card: "hidden", cell: trendCell },
      { key: "used", header: "Used in briefings", align: "right", card: "row", cell: usedCell },
      { key: "last", header: "Last mail", card: "row", value: (row) => fmtAgo(row.activity.lastMailAt), class: "whitespace-nowrap text-surface-300" },
      { key: "action", header: "", align: "right", card: "actions", cell: actionCell },
    ] as Column<Row>[]}
  />
</Page>

{#if adding}
  <AddAccountSheet onclose={() => (adding = false)} />
{/if}
