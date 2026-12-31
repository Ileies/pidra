<script lang="ts">
  /**
   * The launch-email sign-up on the homepage's dark bands. A plain post (`/home` ships no JavaScript) to
   * `?/join`; every outcome is shown by the instance whose `id` is `notify`, which the action lands on.
   */
  interface Props {
    id: string;
    joined: boolean;
    /** What was typed and why it was refused, on the re-rendered page. */
    email?: string;
    error?: string;
  }

  let { id, joined, email = "", error }: Props = $props();
</script>

<div {id} class="scroll-mt-28">
  {#if joined}
    <div role="status" class="flex max-w-lg flex-col gap-1 rounded-xl border border-(--home-leaf)/40 bg-(--home-forest)/60 px-5 py-4">
      <p class="text-lg font-semibold text-white">You’re on the list.</p>
      <p class="text-(--home-mist)">One email the day PIDRA opens, and then we delete your address.</p>
    </div>
  {:else}
    <form method="POST" action="/home?/join#notify" class="flex max-w-lg flex-col gap-2.5">
      <label for="{id}-email" class="font-medium text-(--home-mist)">Get one email the day it opens</label>
      <div class="flex flex-col gap-2.5 sm:flex-row">
        <input
          id="{id}-email"
          name="email"
          type="email"
          required
          maxlength="254"
          autocomplete="email"
          placeholder="you@example.com"
          value={email}
          aria-invalid={error ? "true" : undefined}
          aria-describedby="{id}-note"
          class="h-13 w-full min-w-0 rounded-lg border bg-white sm:flex-1 px-4 text-[17px] text-(--home-ink) placeholder:text-(--home-ink-soft) {error ? 'border-(--home-alert)' : 'border-white'}"
        />
        <button
          type="submit"
          class="h-13 shrink-0 rounded-lg bg-(--home-leaf) px-6 text-[17px] font-semibold text-(--home-night) transition-colors hover:bg-white"
        >Tell me when it’s live</button>
      </div>
      <!-- Off screen for people and skipped by the keyboard; the action drops whatever fills it in. -->
      <div class="absolute -left-[200vw]" aria-hidden="true">
        <label for="{id}-company">Leave this empty</label>
        <input id="{id}-company" name="company" type="text" tabindex="-1" autocomplete="off" />
      </div>
      <p id="{id}-note" role={error ? "alert" : undefined} class="text-sm {error ? 'font-medium text-(--home-alert)' : 'text-(--home-mist)/80'}">
        {#if error}
          {error}
        {:else}
          Just that one. <a href="#address" class="text-inherit underline underline-offset-2 hover:text-white">What happens to your address</a>
        {/if}
      </p>
    </form>
  {/if}
</div>
