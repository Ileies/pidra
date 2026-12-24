<script lang="ts">
  /**
   * The edit sheet of `/contacts`, mounted fresh per opening. `contact` is the row as it was when
   * the sheet opened, so a mirror pull meanwhile cannot replace what is being typed. Posts
   * `?/update`, which records a correction: online-only, never queued.
   */
  import { untrack } from "svelte";
  import { enhance } from "$app/forms";
  import Field from "#lib/components/Field.svelte";
  import Segmented from "#lib/components/Segmented.svelte";
  import Sheet from "#lib/components/Sheet.svelte";
  import type { MirroredContact } from "#lib/mirror/types.js";
  import { offline } from "#lib/offline/state.svelte.js";
  import { sync } from "#lib/offline/sync.js";
  import { priorityOf, type Priority } from "./priorities.js";

  let { contact, onclose }: { contact: MirroredContact; onclose: () => void } = $props();

  let priority = $state<Priority>(untrack(() => priorityOf(contact.priority)));
  let submitting = $state(false);
  // The dialog covers the toast, so a failed save is shown in here and the typed values stay.
  let formError = $state<string | null>(null);

  // Short labels: "High priority" does not fit a quarter of a phone's width.
  const OPTIONS: { key: Priority; label: string }[] = [
    { key: "critical", label: "Critical" },
    { key: "high", label: "High" },
    { key: "normal", label: "Normal" },
    { key: "low", label: "Low" },
  ];
</script>

<Sheet open title="Edit contact" {onclose}>
  <form
    id="contact-form"
    method="POST"
    action="?/update"
    class="flex flex-col gap-4"
    use:enhance={() => {
      submitting = true;
      formError = null;
      return async ({ update, result }) => {
        try {
          if (result.type === "success") onclose();
          else if (result.type === "failure") formError = (result.data?.error as string | undefined) ?? "Could not save the contact.";
          await update();
          // Written on the server, not through the outbox, so this page's offline copy only shows
          // it after a pull; forced, because the throttle would skip it.
          if (result.type === "success") await sync({ force: true });
        } finally {
          submitting = false;
        }
      };
    }}
  >
    <input type="hidden" name="identifier" value={contact.identifier} />
    <input type="hidden" name="priority" value={priority} />

    <p class="m-0 font-mono text-sm text-surface-200 [overflow-wrap:anywhere]">{contact.identifier}</p>

      <Field name="name" label="Name" value={contact.name ?? ""} autocomplete="off" />
      <Field name="relationship" label="Relationship" value={contact.relationship ?? ""} placeholder="service, colleague, insurer…" autocomplete="off" />

    <fieldset class="m-0 min-w-0 border-0 p-0">
      <legend class="mb-1.5 p-0 text-sm text-surface-300">Priority</legend>
      <Segmented options={OPTIONS} bind:value={priority} />
    </fieldset>

    <Field name="contextNotes" label="Context for triage" as="textarea" rows="3" value={contact.contextNotes ?? ""} />

    <!-- The correction layer is append-only and keeps the reasoning, so it is worth asking for one
         line of it while the change is being made. -->
    <Field
      name="statement"
      label="What is true about this sender (optional)"
      hint="Kept with the correction. Left empty, the fields above are recorded as written."
      autocomplete="off"
    />
  </form>

  {#snippet footer()}
    {@const btn = "btn btn-md flex-1 sm:flex-none"}
    <div class="flex flex-col gap-3">
      {#if formError}
        <p class="m-0 break-words rounded border border-error-800 bg-error-950 px-3 py-2 text-sm text-error-400" role="alert">{formError}</p>
      {/if}
      <div class="flex gap-2 sm:justify-end">
        <button type="button" onclick={onclose} class="{btn} btn-solid">Cancel</button>
        <button
          type="submit"
          form="contact-form"
          disabled={submitting || offline.isOffline}
          title={offline.isOffline ? "Needs the connection" : undefined}
          class="{btn} btn-primary"
        >{submitting ? "Saving…" : "Save correction"}</button>
      </div>
    </div>
  {/snippet}
</Sheet>
