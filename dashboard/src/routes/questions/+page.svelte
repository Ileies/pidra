<script lang="ts">
  import ShowMore from "#lib/components/ShowMore.svelte";
  import { Paged } from "#lib/ui/paged.svelte.js";
  import { autosize } from "#lib/ui/autosize.js";
  import { deserialize, enhance, type SubmitFunction } from "$app/forms";
  import { refreshAll } from "$app/navigation";
  import Page from "#lib/components/Page.svelte";
  import EmptyState from "#lib/components/EmptyState.svelte";
  import Spinner from "#lib/components/Spinner.svelte";
  import { fmtDay, fmtDateTimeShort } from "#lib/format.js";
  import { net } from "#lib/offline/net.js";
  import { groupSources } from "#lib/questionSources.js";
  import { toasts } from "#lib/toast.svelte.js";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
  // Online-only open-question queue. Form actions `answer` / `dismiss` / `reopen` live in
  // +page.server.ts; `answer` and `dismiss` are matched below by `action.search`.

  /** Typed answers by question id, so an answer sent for one card never clears another's draft. */
  let drafts = $state<Record<string, string>>({});
  /** The request in flight per question id: a card locks only itself, never its neighbours. */
  let busy = $state<Record<string, "answer" | "dismiss">>({});

  const FAILED = "That did not go through.";
  const MAX_SOURCES = 3;

  const pager = new Paged(20);

  const hasDraft = (id: string) => Boolean(drafts[id]?.trim());

  function submit(id: string): SubmitFunction {
    return ({ action }) => {
      const op = action.search === "?/dismiss" ? "dismiss" : "answer";
      busy[id] = op;
      return async ({ result, update }) => {
        if (result.type === "failure") {
          delete busy[id];
          toasts.error(String(result.data?.error ?? FAILED));
          return;
        }
        if (result.type === "success") {
          if (op === "answer") {
            delete drafts[id];
            toasts.success("Answer saved. The assistant is acting on it - see Recently closed.");
          } else {
            // The draft stays, so an undone dismissal brings back what was typed.
            toasts.success("Question dismissed.", () => reopen(id));
          }
        }
        // Unlock only after the reload: until then the card is still on screen.
        await update({ reset: false });
        delete busy[id];
      };
    };
  }

  /** Undo of a dismissal. The path is absolute because the toast outlives this page. */
  async function reopen(id: string) {
    const body = new FormData();
    body.set("id", id);
    const response = await net("/questions?/reopen", {
      method: "POST",
      headers: { accept: "application/json", "x-sveltekit-action": "true" },
      body,
    });
    const result = deserialize(await response.text());
    if (result.type === "failure") throw new Error(String(result.data?.error ?? FAILED));
    if (result.type !== "success") throw new Error(FAILED);
    await refreshAll();
  }

  function sendOnShortcut(event: KeyboardEvent, id: string) {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (hasDraft(id) && !busy[id]) (event.currentTarget as HTMLTextAreaElement).form?.requestSubmit();
    }
  }

  function kindLabel(q: PageData["open"][number]): string {
    if (q.kind === "review") return "Weekly review";
    if (q.kind === "chat") return "Asked by the assistant";
    if (q.kind === "context") return "About you";
    // Questions the retired entity enrichment raised can still sit in the queue.
    return q.sources[0]?.source_type === "entity" ? "Question" : "Mail";
  }
</script>

{#snippet sources(q: PageData["open"][number])}
  {@const groups = groupSources(q.sources, q.firstAsked)}
  {#if groups.length > 0}
    <ul class="flex flex-col gap-1.5">
      {#each groups.slice(0, MAX_SOURCES) as source, i (i)}
        <li class="min-w-0">
          <p class="break-words text-surface-300">
            {source.from}{#if source.count > 1}{" "}({source.count}){/if}{#if source.when}{" "}<span class="text-surface-400">· {source.when}</span>{/if}
          </p>
          {#if source.subject}<p class="line-clamp-2 break-words" title={source.subject}>{source.subject}</p>{/if}
        </li>
      {/each}
      {#if groups.length > MAX_SOURCES}
        <li>and {groups.length - MAX_SOURCES} more</li>
      {/if}
    </ul>
  {/if}
{/snippet}

<Page title="Questions" size="app" class="flex flex-col gap-6">
  <div class="flex flex-col gap-1">
    <div class="flex flex-wrap items-center justify-between gap-x-4">
      <h1 class="text-xl font-bold text-surface-50">
        {#if data.open.length === 0}Questions{:else}{data.open.length} open question{data.open.length === 1 ? "" : "s"}{/if}
      </h1>
      <a href="/questions/closed" class="tap inline-flex items-center text-sm text-primary-300 no-underline hover:text-primary-200">Recently closed</a>
    </div>
    {#if data.open.length > 0}
      <p class="text-xs text-surface-400">The assistant acts on each answer right away. Briefings never wait for one.</p>
    {/if}
  </div>

  {#if data.open.length === 0}
    <EmptyState
      title="No open questions."
      hint="Questions come in when mail arrives from a sender the system cannot place, and with the weekly review. They wait here until you answer them."
    />
  {:else}
    <!-- Each card spans three rows of this grid (question, origin, answer), so the answer fields of a
         row line up, and one that grows pushes only its own buttons down. -->
    <ul class="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 gap-4">
      {#each pager.slice(data.open) as q (q.id)}
        <li class="row-span-3 grid min-w-0 grid-rows-subgrid gap-y-3 rounded-lg border border-surface-700 bg-surface-900 p-4 sm:p-5">
          <label for="answer-{q.id}" class="block break-words text-base font-medium text-surface-50">{q.question}</label>

          <div class="flex min-w-0 flex-col gap-1.5 text-xs text-surface-400">
            <p>
              {kindLabel(q)} ·
              {#if q.timesAsked > 1}came up on {q.timesAsked} days since {fmtDay(q.firstAsked)}{:else}{fmtDay(q.firstAsked)}{/if}
            </p>
            {@render sources(q)}
            {#if q.history.length > 0}
              <details>
                <summary class="tap select-none hover:text-surface-200">
                  Rephrased {q.history.length === 1 ? "once" : `${q.history.length} times`}
                </summary>
                <ol class="mt-2 flex flex-col gap-2 border-l border-surface-700 pl-3">
                  {#each [...q.history].reverse() as rev, i (i)}
                    <li>
                      <p class="text-surface-300">{rev.question}</p>
                      <p>Changed {fmtDateTimeShort(rev.at)}{#if rev.reason}: {rev.reason}{/if}</p>
                    </li>
                  {/each}
                </ol>
              </details>
            {/if}
          </div>

          <form method="POST" action="?/answer" use:enhance={submit(q.id)} class="flex flex-col gap-3">
            <input type="hidden" name="id" value={q.id} />
            <textarea
              id="answer-{q.id}"
              name="answer"
              rows="2"
              bind:value={drafts[q.id]}
              use:autosize={{ value: drafts[q.id] }}
              onkeydown={(event) => sendOnShortcut(event, q.id)}
              readonly={Boolean(busy[q.id])}
              placeholder="Your answer"
              class="input-base-flush w-full resize-none"
            ></textarea>

            <div class="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={!hasDraft(q.id) || Boolean(busy[q.id])}
                class="btn btn-md font-medium {hasDraft(q.id)
                  ? 'border-primary-600 bg-primary-700 text-primary-50 hover:bg-primary-600'
                  : 'btn-ghost'}"
              >
                {#if busy[q.id] === "answer"}<Spinner label="Sending" />{/if}
                Send
              </button>
              <button
                type="submit"
                formaction="?/dismiss"
                disabled={Boolean(busy[q.id])}
                class="btn btn-md btn-quiet"
              >
                {#if busy[q.id] === "dismiss"}<Spinner label="Dismissing" />{/if}
                Dismiss
              </button>
            </div>
          </form>
        </li>
      {/each}
    </ul>
    <ShowMore {pager} total={data.open.length} />
  {/if}
</Page>
