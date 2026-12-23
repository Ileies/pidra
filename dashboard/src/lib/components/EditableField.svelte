<script lang="ts">
  /**
   * One setting on a page that is for reading: the value, and a pencil that swaps in its control with Save and Cancel. Only this
   * field is posted, so the action must change what the form carries and nothing else. A refused save stays inline next to the typed
   * value and never reaches the page's `form`; a successful one does (the page toasts its `message`), and the control closes once
   * the reloaded value is there. The value shown is `display`, else `value`, else `empty`.
   */
  import { tick, type Snippet } from "svelte";
  import Pencil from "@lucide/svelte/icons/pencil";
  import { enhance } from "$app/forms";
  import Field from "#lib/components/Field.svelte";

  interface Props {
    name: string;
    label: string;
    /** What the control starts from. */
    value?: string;
    display?: Snippet;
    /** Shown muted when there is no value. */
    empty?: string;
    mono?: boolean;
    /** Explains the setting, in both states. */
    hint?: string;
    /** Explains the edit, only while editing. */
    editHint?: string;
    /** Form action, e.g. "?/update". */
    action?: string;
    /** Further props for the `Field` control: `as`, `rows`, `type`, `required`, `placeholder`, ... */
    control?: Record<string, unknown>;
  }

  let { name, label, value = "", display, empty = "Not set", mono = false, hint, editHint, action = "?/update", control = {} }: Props = $props();

  let editing = $state(false);
  let saving = $state(false);
  let error = $state<string | null>(null);
  let root = $state<HTMLDivElement>();

  async function toggle(open: boolean) {
    editing = open;
    error = null;
    await tick();
    root?.querySelector<HTMLElement>(open ? "input, textarea, select" : "button")?.focus();
  }
</script>

<div bind:this={root} role="group" aria-label={label} class="py-3">
  {#if editing}
    <form
      method="POST"
      {action}
      class="flex flex-col gap-2"
      use:enhance={() => {
        saving = true;
        error = null;
        return async ({ update, result }) => {
          try {
            if (result.type === "failure") error = (result.data?.error as string | undefined) ?? "Could not save this.";
            else if (result.type === "error") error = "Could not save this. Try again.";
            else {
              await update({ reset: false });
              await toggle(false);
            }
          } finally {
            saving = false;
          }
        };
      }}
    >
      <Field
        {name}
        {label}
        {value}
        {mono}
        hint={editHint ?? hint}
        onkeydown={(event: KeyboardEvent) => {
          if (event.key === "Escape") toggle(false);
        }}
        {...control}
      />
      {#if error}<p class="m-0 break-words text-xs text-error-400" role="alert">{error}</p>{/if}
      <div class="flex gap-2">
        <button type="submit" disabled={saving} class="btn btn-sm btn-primary">{saving ? "Saving…" : "Save"}</button>
        <button type="button" onclick={() => toggle(false)} class="btn btn-sm btn-solid">Cancel</button>
      </div>
    </form>
  {:else}
    <div class="flex items-start justify-between gap-3">
      <div class="flex min-w-0 flex-col gap-0.5">
        <span class="text-xs text-surface-400">{label}</span>
        {#if display}
          {@render display()}
        {:else if value}
          <span class="whitespace-pre-wrap text-sm text-surface-100 {mono ? 'break-all font-mono' : 'break-words'}">{value}</span>
        {:else}
          <span class="text-sm text-surface-400">{empty}</span>
        {/if}
        {#if hint}<span class="text-xs text-surface-500">{hint}</span>{/if}
      </div>
      <button type="button" onclick={() => toggle(true)} aria-label="Edit {label}" title="Edit" class="btn btn-quiet btn-bare shrink-0 py-1">
        <Pencil class="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  {/if}
</div>
