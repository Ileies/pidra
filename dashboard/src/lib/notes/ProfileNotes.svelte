<script lang="ts">
  import { onDestroy } from "svelte";
  import { filterNotes, type NotesFilter } from "#lib/offline/repo.js";
  import { queueProfileNote } from "#lib/offline/profile-runtime.js";
  import type { ActiveProfile } from "#lib/offline/profile-db.js";
  import { intentIsFor, type Intent, type Payloads } from "#lib/offline/intents.js";
  import { SCOPE_FALLBACK_CLASS, SCOPE_INFO, type Draft, type NoteRow } from "#lib/notes/api.js";
  import { parseFilter } from "#lib/notes/filterUrl.js";
  import { draftTargeting, isDormant, targetingBadges, targetingPatch, targetsOf } from "#lib/notes/targeting.js";
  import { fmtDay, utcDay } from "#lib/format.js";
  import { label } from "#lib/labels.js";
  import NoteEditor from "#lib/notes/NoteEditor.svelte";
  import NotesNarrowFilter from "#lib/notes/NotesNarrowFilter.svelte";
  import Page from "#lib/components/Page.svelte";
  import EmptyState from "#lib/components/EmptyState.svelte";
  import Masonry from "#lib/components/Masonry.svelte";

  // The route keys this entire subtree by account and epoch so an old editor cannot be reused.
  let {
    profile, notes, pending = [], failures = [],
  }: { profile: ActiveProfile | null; notes: NoteRow[]; pending?: Intent[]; failures?: Intent[] } = $props();
  let filter = $state<NotesFilter>(parseFilter(new URLSearchParams()));
  let draft = $state<Draft | null>(null);
  let original = $state<NoteRow | null>(null);
  let writing = $state(false);
  let status = $state("");
  let failed = $state(false);
  let mounted = true;
  onDestroy(() => { mounted = false; });

  const shown = $derived(filterNotes(notes, filter));
  const trash = $derived(notes.filter((note) => note.deleted_at !== null).length);
  const dormant = $derived(notes.filter((note) => !note.deleted_at && isDormant(note, utcDay())).length);
  const noteFailures = $derived(failures.filter((write) => write.kind.startsWith("note.")).length);

  // The shared editor uses snake_case; the account queue keeps the typed intent wire shape.
  function patchFor(note: NoteRow, value: Draft): Payloads["note.update"]["patch"] {
    const targeting = targetingPatch(note, value);
    const content = value.content.trim();
    const expiry = value.expires || null;
    return {
      ...(content === note.content ? {} : { content }),
      ...(value.scope === note.scope ? {} : { scope: value.scope }),
      ...(expiry === (note.expires_at ?? null) ? {} : { expiresAt: expiry }),
      ...(targeting.steps === undefined ? {} : { steps: targeting.steps }),
      ...(targeting.applies_to === undefined ? {} : { appliesTo: targeting.applies_to }),
      ...(targeting.active_from === undefined ? {} : { activeFrom: targeting.active_from }),
    };
  }

  const dirty = $derived(!!draft && (original ? Object.keys(patchFor(original, draft)).length > 0 : !!draft.content.trim()));

  function intent<K extends keyof Payloads & `note.${string}`>(kind: K, payload: Payloads[K]): Intent {
    // The runtime assigns the queue sequence.
    return { kind, payload, id: crypto.randomUUID(), seq: 0, createdAt: new Date().toISOString(), attempts: 0, lastError: null } as Intent;
  }

  function setFilter(patch: Partial<NotesFilter>) {
    filter = { ...filter, ...patch };
  }

  function start(note?: NoteRow) {
    if (draft || writing) return;
    if (!note && filter.view === "deleted") setFilter({ view: "active" });
    // Retain the base seen on opening, not a later snapshot of the note while the user types.
    original = note ?? null;
    draft = {
      content: note?.content ?? "", scope: note?.scope ?? (filter.scope || "global"), expires: note?.expires_at ?? "",
      ...draftTargeting(note), saving: false, error: null,
    };
  }

  function cancel() {
    if (writing) return;
    draft = null;
    original = null;
  }

  async function queue(write: Intent): Promise<boolean> {
    if (writing || !profile) return false;
    const expected = { user: profile.user, epoch: profile.epoch };
    writing = true;
    status = "";
    failed = false;
    try {
      if (await queueProfileNote(write, expected)) {
        if (mounted) status = "Saved to this device for sync.";
        return true;
      }
      if (mounted) status = "The local profile changed. This edit was not queued.";
    } catch {
      if (mounted) status = "Could not save to this device. Try again.";
    } finally {
      if (mounted) writing = false;
    }
    if (mounted) failed = true;
    return false;
  }

  async function save() {
    if (!draft || writing) return;
    const content = draft.content.trim();
    if (!content) {
      draft.error = "A note cannot be empty.";
      return;
    }
    const patch = original ? patchFor(original, draft) : null;
    if (patch && Object.keys(patch).length === 0) { cancel(); return; }
    const write = original && patch ? intent("note.update", { id: original.id, baseUpdatedAt: original.updated_at, patch })
      : intent("note.create", {
        id: crypto.randomUUID(), content, scope: draft.scope, expiresAt: draft.expires || null,
        steps: [...draft.steps], appliesTo: targetsOf(draft), activeFrom: draft.activeFrom || null,
      });
    const editing = draft;
    editing.saving = true;
    editing.error = null;
    if (await queue(write)) {
      if (mounted) cancel();
    } else if (mounted) {
      editing.saving = false;
      // Keep the editor open with the unsaved text on a local queue failure.
      editing.error = status;
    }
  }

  async function deleteDraft() {
    if (original && !writing && await queue(intent("note.delete", { id: original.id }))) {
      if (mounted) cancel();
    }
  }

  async function restore(note: NoteRow) {
    if (draft) return;
    await queue(intent("note.restore", { id: note.id }));
  }
</script>

{#if !profile}
  <Page title="Notes" size="app">
    <EmptyState title="No verified local profile" hint="Start with an authenticated test account to read or write notes on this device." />
  </Page>
{:else}
<Page title="Notes" size="app" class="flex flex-col gap-4">
  <p class="text-xs text-surface-400">Local account test. History and bulk editing are not enabled here.</p>
  <div class="flex flex-wrap items-center gap-2">
    <input
      type="search"
      value={filter.query}
      oninput={(event) => setFilter({ query: event.currentTarget.value })}
      aria-label="Search notes"
      placeholder="Search notes…"
      class="input-base min-w-0 grow"
    />
    <button type="button" class="btn btn-md btn-primary" disabled={!!draft || writing} onclick={() => start()}>New note</button>
  </div>
  <div class="flex flex-wrap items-center gap-2" aria-label="View" role="group">
    <button type="button" class="btn btn-sm btn-solid" aria-pressed={filter.view !== "deleted"} onclick={() => setFilter({ view: "active" })}>Notes</button>
    <button type="button" class="btn btn-sm btn-solid" aria-pressed={filter.view === "deleted"} onclick={() => setFilter({ view: "deleted" })}>
      Trash{#if trash > 0} ({trash}){/if}
    </button>
    <label class="flex items-center gap-2 text-xs text-surface-400">
      Scope
      <select class="input-base" value={filter.scope} onchange={(event) => setFilter({ scope: event.currentTarget.value })}>
        <option value="">All</option>
        {#each Object.keys(SCOPE_INFO) as scope (scope)}
          <option value={scope}>{label(scope)}</option>
        {/each}
      </select>
    </label>
  </div>
  <details class="text-xs text-surface-400">
    <summary class="cursor-pointer py-1">More filters</summary>
    <NotesNarrowFilter {filter} dormantCount={dormant} onchange={setFilter} />
  </details>

  {#if draft}
    <div class="rounded-lg border border-primary-700 bg-surface-900">
      <NoteEditor
        bind:draft
        {dirty}
        existing={original ? { revisionCount: 0 } : undefined}
        onSave={save}
        onCancel={cancel}
        onDelete={original ? deleteDraft : undefined}
      />
    </div>
  {/if}

  <p class={failed ? "text-xs text-error-400" : "text-xs text-surface-400"} role="status">{status}</p>
  {#if noteFailures > 0}
    <p class="text-xs text-warning-400">
      {noteFailures} {noteFailures === 1 ? "change could" : "changes could"} not sync and {noteFailures === 1 ? "is" : "are"} still saved for this account on this device.
    </p>
  {/if}

  {#if shown.length === 0 && !draft}
    {#if filter.view === "deleted"}
      <EmptyState title={trash > 0 ? "No notes match." : "The trash is empty."} />
    {:else if notes.length === trash}
      <EmptyState title="No notes yet." hint="Notes are standing instructions for the briefing." />
    {:else}
      <EmptyState title="No notes match." hint="Try another search or scope." />
    {/if}
  {:else}
    <Masonry items={shown} key={(note) => note.id}>
      {#snippet children(note)}
        <article class="rounded-lg border border-surface-700 bg-surface-900">
          {#if note.deleted_at}
            <p class="px-4 pt-4 text-sm text-surface-300 whitespace-pre-wrap [overflow-wrap:anywhere]">{note.content}</p>
          {:else}
            <button
              type="button"
              onclick={() => start(note)}
              disabled={!!draft || writing}
              title="Click to edit"
              class="block w-full border-none bg-transparent px-4 pt-4 text-left text-sm whitespace-pre-wrap [overflow-wrap:anywhere]"
            >{note.content}</button>
          {/if}
          <div class="flex flex-wrap items-center gap-2 px-4 pb-3 pt-2.5 text-xs text-surface-400">
            <span class="badge border {SCOPE_INFO[note.scope]?.classes ?? SCOPE_FALLBACK_CLASS}">{label(note.scope)}</span>
            {#each targetingBadges(note) as badge (badge.text)}
              <span class="badge border border-surface-700 whitespace-normal [overflow-wrap:anywhere]" title={badge.title}>{badge.text}</span>
            {/each}
            {#if note.expires_at}<span>Expires {fmtDay(note.expires_at)}</span>{/if}
            {#if pending.some((write) => intentIsFor(write, "note", note.id))}
              <span class="badge border border-warning-800 text-warning-300">Queued</span>
            {/if}
            {#if note.deleted_at}
              <button type="button" onclick={() => restore(note)} disabled={!!draft || writing} class="btn btn-sm btn-solid ml-auto">Restore</button>
            {/if}
          </div>
        </article>
      {/snippet}
    </Masonry>
  {/if}
</Page>
{/if}
