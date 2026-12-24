<script lang="ts">
  // `/contacts`: mirrored sender directory from `+page.ts`, grouped by priority, with a live search
  // and priority chips. Editing opens `ContactSheet` (online-only, a bridge correction).
  import Pencil from "@lucide/svelte/icons/pencil";
  import { setPageContext } from "#lib/assistant/state.svelte.js";
  import { focusFrom } from "#lib/assistant/pageContext.js";
  import Page from "#lib/components/Page.svelte";
  import Badge from "#lib/components/Badge.svelte";
  import Card from "#lib/components/Card.svelte";
  import EmptyState from "#lib/components/EmptyState.svelte";
  import SearchField from "#lib/components/SearchField.svelte";
  import { fmtDate, fmtNum } from "#lib/format.js";
  import { label as displayLabel } from "#lib/labels.js";
  import { toastFormResult } from "#lib/toast.svelte.js";
  import { offline } from "#lib/offline/state.svelte.js";
  import ContactSheet from "./ContactSheet.svelte";
  import { PRIORITIES, priorityOf, type Priority } from "./priorities.js";
  import type { PageData, ActionData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();

  type ContactRow = PageData["contacts"][number];

  $effect(() => toastFormResult(form));

  let query = $state("");
  let only = $state<Priority | null>(null);
  let editing = $state.raw<ContactRow | null>(null);

  /** The priorities in use, highest first, with how many contacts each has before any filter. */
  const inUse = $derived(
    PRIORITIES.map((priority) => ({ priority, count: data.contacts.filter((c) => priorityOf(c.priority) === priority).length })).filter(
      (entry) => entry.count > 0,
    ),
  );

  const shown = $derived.by(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return data.contacts.filter((contact) => {
      if (only && priorityOf(contact.priority) !== only) return false;
      const text = [contact.name, contact.identifier, contact.relationship, contact.contextNotes].join(" ").toLowerCase();
      return words.every((word) => text.includes(word));
    });
  });

  // The rows arrive busiest sender first, and grouping keeps that order.
  const groups = $derived(
    PRIORITIES.map((priority) => ({ priority, rows: shown.filter((c) => priorityOf(c.priority) === priority) })).filter(
      (group) => group.rows.length > 0,
    ),
  );

  $effect(() => {
    setPageContext({
      surface: "context",
      route: "/contacts",
      digest: `Sender directory: ${shown.length} of ${data.contacts.length} contacts shown${only ? `, priority ${only}` : ""}${query.trim() ? `, search "${query.trim()}"` : ""}. Not a social graph - it answers who a From address belongs to and how much triage should care.`,
      focus: focusFrom(groups.flatMap((group) => group.rows), "contact", (contact) => ({
        id: contact.identifier,
        label: `${contact.name ?? contact.identifier}${contact.relationship ? ` - ${contact.relationship}` : ""}`,
      })),
    });
  });

  const HEADING_TONE: Record<Priority, string> = {
    critical: "text-error-400",
    high: "text-warning-400",
    normal: "text-surface-200",
    low: "text-surface-400",
  };

  /** The whole row opens the editor, except while its text is being selected (copying an address). */
  function openFromRow(contact: ContactRow) {
    if (offline.isOffline || window.getSelection()?.toString()) return;
    editing = contact;
  }

  function clearFilters() {
    query = "";
    only = null;
  }
</script>

{#snippet row(contact: ContactRow)}
  <!-- The pencil button is the keyboard and screen reader way in; the row click is a larger target for it. -->
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
  <li
    onclick={() => openFromRow(contact)}
    class="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 px-4 py-2.5 transition-colors
           md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_6rem_8.5rem_2rem] md:items-center
           {offline.isOffline ? '' : 'cursor-pointer hover:bg-surface-800/50'}"
  >
    <div class="min-w-0">
      <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span class="text-sm font-medium text-surface-100 [overflow-wrap:anywhere]">{contact.name ?? contact.identifier}</span>
        {#if contact.locked}
          <Badge tone="primary" title="A correction owns this row; a Context Builder re-seed will not touch it">Corrected</Badge>
        {/if}
      </div>
      {#if contact.name && contact.name !== contact.identifier}
        <div class="text-xs text-surface-400 [overflow-wrap:anywhere]">{contact.identifier}</div>
      {/if}
    </div>

    <div class="min-w-0 max-md:col-span-2 max-md:row-start-2 {contact.relationship || contact.contextNotes ? '' : 'max-md:hidden'}">
      {#if contact.relationship}
        <p class="m-0 text-sm text-surface-200 break-words">{contact.relationship}</p>
      {/if}
      {#if contact.contextNotes}
        <p class="m-0 text-xs text-surface-400 whitespace-pre-wrap break-words">{contact.contextNotes}</p>
      {/if}
    </div>

    <!-- One line on a phone, two right-aligned columns from `md`. -->
    <div class="flex gap-x-4 text-xs text-surface-400 tabular-nums max-md:col-span-2 max-md:row-start-3 md:contents">
      <span class="md:text-right">{fmtNum(contact.emailCount)} {contact.emailCount === 1 ? "email" : "emails"}</span>
      <span class="whitespace-nowrap md:text-right">{contact.firstSeen ? `since ${fmtDate(contact.firstSeen)}` : ""}</span>
    </div>

    <button
      type="button"
      aria-label="Edit {contact.name ?? contact.identifier}"
      aria-haspopup="dialog"
      disabled={offline.isOffline}
      title={offline.isOffline ? "Needs the connection" : "Edit"}
      onclick={(event) => {
        event.stopPropagation();
        editing = contact;
      }}
      class="btn btn-quiet btn-icon h-8 w-8 max-md:col-start-2 max-md:row-start-1 max-md:-mr-2 max-md:-mt-1"
    ><Pencil class="h-4 w-4" aria-hidden="true" /></button>
  </li>
{/snippet}

<Page title="Contacts" size="app" class="flex flex-col gap-5">
  {#if offline.isOffline}
    <p class="text-xs text-warning-400 max-w-prose">
      Editing needs the connection: a change here is recorded as a correction, and corrections are
      never queued offline.
    </p>
  {/if}

  {#if data.contacts.length === 0}
    <EmptyState
      title="No contacts yet."
      hint="Contacts are seeded by the Context Builder and added by Phase 6 when a briefing names a sender worth remembering."
    />
  {:else}
    <div class="flex flex-col gap-3 lg:flex-row lg:items-center">
      <SearchField
        value={query}
        oninput={(value) => (query = value)}
        placeholder="Search name, address or relationship…"
        label="Search contacts"
        class="lg:flex-1"
      />
      {#if inUse.length > 1}
        <div role="group" aria-label="Filter by priority" class="flex flex-wrap gap-1.5">
          <button type="button" aria-pressed={only === null} onclick={() => (only = null)} class="chip {only === null ? 'chip-on' : 'chip-off'}">
            All <span class="tabular-nums opacity-70">{data.contacts.length}</span>
          </button>
          {#each inUse as { priority, count } (priority)}
            <button
              type="button"
              aria-pressed={only === priority}
              onclick={() => (only = only === priority ? null : priority)}
              class="chip {only === priority ? 'chip-on' : 'chip-off'}"
            >{displayLabel(priority)} <span class="tabular-nums opacity-70">{count}</span></button>
          {/each}
        </div>
      {/if}
    </div>

    {#each groups as group (group.priority)}
      <section aria-labelledby="priority-{group.priority}" class="flex flex-col gap-2">
        <h2 id="priority-{group.priority}" class="text-sm font-semibold {HEADING_TONE[group.priority]}">
          {displayLabel(group.priority)} <span class="font-normal text-surface-400 tabular-nums">{group.rows.length}</span>
        </h2>
        <Card as="ul" class="divide-y divide-surface-800 overflow-hidden">
          {#each group.rows as contact (contact.id)}
            {@render row(contact)}
          {/each}
        </Card>
      </section>
    {:else}
      <EmptyState title="No contacts match.">
        <button type="button" onclick={clearFilters} class="btn btn-sm btn-ghost mt-2">Clear filters</button>
      </EmptyState>
    {/each}
  {/if}
</Page>

{#if editing}
  {#key editing.id}
    <ContactSheet contact={editing} onclose={() => (editing = null)} />
  {/key}
{/if}
