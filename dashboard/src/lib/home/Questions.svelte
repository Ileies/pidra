<script lang="ts">
  /**
   * The homepage's questions and answers. The last one says what happens to a launch-list address and holds the form
   * that takes it off again (`?/leave`), which works without an account because nobody on the list has one.
   */
  interface Props {
    left: boolean;
    /** What was typed into the removal form and why it was refused. */
    email?: string;
    error?: string;
  }

  let { left, email = "", error }: Props = $props();

  const answers = [
    {
      q: "When does it open?",
      a: "There’s no date yet. PIDRA is running every morning for a small private beta, and it opens once that has proved itself. Leave your address and you’ll hear on the day.",
    },
    {
      q: "Can I get into the beta?",
      a: "The beta is by invitation only for now. If you were invited, open the link you were sent once to set up your account. After that, use Log in at the top of this page.",
    },
    {
      q: "What will it cost?",
      a: "That isn’t decided yet. The private beta is free.",
    },
    {
      q: "Which mailboxes work?",
      a: "Gmail, Outlook and any mailbox that offers IMAP, which most do. You can connect several, and say for each one whether it’s personal, for work or just for newsletters.",
    },
  ];
</script>

{#snippet question(text: string)}
  <summary class="flex cursor-pointer items-center justify-between gap-6 py-5">
    <h3>{text}</h3>
    <svg viewBox="0 0 20 20" class="h-5 w-5 shrink-0 transition-transform group-open:rotate-45" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
      <path d="M10 4v12M4 10h12" />
    </svg>
  </summary>
{/snippet}

<div class="border-t border-(--home-rule)">
  {#each answers as { q, a } (q)}
    <details class="group border-b border-(--home-rule)">
      {@render question(q)}
      <p class="max-w-[62ch] pb-6 text-[17px] leading-relaxed text-(--home-ink-soft)">{a}</p>
    </details>
  {/each}

  <details open={left || !!error} class="group border-b border-(--home-rule)">
    {@render question("What happens to my email address?")}
    <!-- The anchor is inside, not on the details: following a link to it then opens a closed one. -->
    <div id="address" class="flex max-w-[62ch] scroll-mt-28 flex-col gap-4 pb-6 text-[17px] leading-relaxed text-(--home-ink-soft)">
      <p>
        It waits on a list for one email, the one that says PIDRA is open. Then the list is deleted. Your address isn’t used
        for anything else, and there’s more in the <a href="/privacy" class="text-(--home-forest) underline underline-offset-2">privacy policy</a>.
      </p>
      {#if left}
        <p role="status" class="font-semibold text-(--home-forest)">Done. Your address is off the list.</p>
      {:else}
        <form method="POST" action="/home?/leave#address" class="flex flex-col gap-2">
          <label for="leave-email">Changed your mind? Take your address off the list.</label>
          <div class="flex flex-col gap-2 sm:flex-row">
            <input
              id="leave-email"
              name="email"
              type="email"
              required
              maxlength="254"
              autocomplete="email"
              placeholder="you@example.com"
              value={email}
              aria-invalid={error ? "true" : undefined}
              aria-describedby={error ? "leave-error" : undefined}
              class="h-12 w-full min-w-0 rounded-lg border border-(--home-ink-soft) sm:flex-1 bg-white px-4 text-(--home-ink) placeholder:text-(--home-ink-soft)"
            />
            <button type="submit" class="h-12 shrink-0 rounded-lg border border-(--home-forest) px-5 font-semibold text-(--home-forest) transition-colors hover:bg-(--home-forest) hover:text-white">Remove it</button>
          </div>
          {#if error}<p id="leave-error" role="alert" class="font-medium text-(--home-alert-ink)">{error}</p>{/if}
        </form>
      {/if}
    </div>
  </details>
</div>
