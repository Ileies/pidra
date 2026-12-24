<script lang="ts">
  /**
   * `/[date]` for today while there is no briefing: what is happening with it (`awaiting.ts`), then the
   * newest briefing to read meanwhile. A new account sees what its first one will be made from instead,
   * with the missing pieces linked. Nothing here starts a run: only the scheduled job does.
   */
  import type { Component } from "svelte";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import CircleAlert from "@lucide/svelte/icons/circle-alert";
  import CircleCheck from "@lucide/svelte/icons/circle-check";
  import CircleDashed from "@lucide/svelte/icons/circle-dashed";
  import PenLine from "@lucide/svelte/icons/pen-line";
  import Sunrise from "@lucide/svelte/icons/sunrise";
  import WifiOff from "@lucide/svelte/icons/wifi-off";
  import Card from "#lib/components/Card.svelte";
  import Spinner from "#lib/components/Spinner.svelte";
  import { fmtDay } from "#lib/format.js";
  import { netJson } from "#lib/offline/net.js";
  import { poll } from "#lib/offline/poll.js";
  import { offline } from "#lib/offline/state.svelte.js";
  import type { Onboarding } from "#lib/onboarding.js";
  import { briefingWait, type BriefingStatus, type WaitKind } from "./awaiting.js";

  interface Props {
    date: string;
    status: BriefingStatus | null;
    /** The account has never had a briefing on any day. */
    first: boolean;
    /** The newest briefing on this device. */
    latest?: { date: string; summary: string | null } | null;
    /** The local profile fixture: no links to pages it does not serve, and no onboarding request. */
    readOnly?: boolean;
  }

  let { date, status, first, latest = null, readOnly = false }: Props = $props();

  let setup = $state<Onboarding | null>(null);
  $effect(() => {
    if (!first || readOnly) return;
    const stop = poll(async () => {
      setup = await netJson<Onboarding>("/api/onboarding");
      stop();
    }, 5000, { immediate: true });
    return stop;
  });

  // Read again with every status answer, so 06:30 passes on a page that is simply left open.
  const now = $derived.by(() => {
    void status;
    return new Date();
  });
  const wait = $derived(
    briefingWait({ date, now, status, offline: offline.isOffline, first, joinedAt: readOnly ? null : setup?.joinedAt }),
  );

  const ICONS: Partial<Record<WaitKind, Component>> = {
    scheduled: Sunrise,
    due: Sunrise,
    missed: Sunrise,
    writing: PenLine,
    failed: CircleAlert,
    offline: WifiOff,
  };
  const Icon = $derived(ICONS[wait.kind]);
  const busy = $derived(wait.kind === "writing" || wait.kind === "due");

  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  /** `done` is null until the server has answered: no tick and no gap is claimed before that. */
  const pieces = $derived([
    {
      label: "Your mail",
      done: setup && setup.emailAccounts > 0,
      text: setup && setup.emailAccounts > 0 ? `${plural(setup.emailAccounts, "mailbox", "mailboxes")} connected` : "Connect a mailbox, or the briefing has no mail in it",
      href: "/settings/email-accounts",
    },
    {
      label: "Your sources",
      done: setup && setup.feeds > 0,
      text: setup && setup.feeds > 0 ? `${plural(setup.feeds, "news feed")} added` : "Add the sites you like to read",
      href: setup && setup.feeds > 0 ? "/settings/newsletters" : "/welcome",
    },
    {
      label: "What matters to you",
      done: setup && setup.questions > 0 && setup.openQuestions === 0,
      text: !setup || setup.questions === 0
        ? "Answer a few questions about where you live and what you follow"
        : setup.openQuestions > 0 ? `${plural(setup.openQuestions, "question")} waiting for your answer` : "Questions answered",
      href: setup && setup.questions > 0 ? "/questions" : "/welcome",
    },
  ]);
</script>

<div class="mx-auto flex w-full max-w-xl flex-col gap-8 py-8 sm:py-14">
  <div class="flex flex-col items-center gap-3 text-center" role="status">
    <span
      class="flex h-14 w-14 items-center justify-center rounded-full border {wait.kind === 'failed'
        ? 'border-error-800 bg-error-950 text-error-400'
        : 'border-primary-800 bg-primary-950 text-primary-300'}"
    >
      {#if Icon}
        <Icon class="h-6 w-6" strokeWidth={1.75} aria-hidden="true" />
      {:else}
        <Spinner size="md" label={wait.title} />
      {/if}
    </span>
    <h1 class="text-xl font-bold text-balance text-surface-50">{wait.title}</h1>
    <p class="max-w-prose text-sm text-pretty text-surface-300">
      {#if busy}<Spinner label="In progress" />{/if}
      {wait.detail}
    </p>
    {#if wait.kind === "failed" && !readOnly}
      <a href="/runs" class="text-sm text-primary-400 no-underline hover:text-primary-300">See what went wrong →</a>
    {/if}
  </div>

  {#if first && !readOnly}
    <section class="flex flex-col gap-3" aria-labelledby="made-from">
      <h2 id="made-from" class="text-sm font-semibold text-surface-200">What it will be made from</h2>
      <Card as="ul" class="divide-y divide-surface-800 overflow-hidden">
        {#each pieces as piece (piece.label)}
          <li>
            <a href={piece.href} class="flex items-center gap-3 px-4 py-3 no-underline transition-colors hover:bg-surface-800">
              {#if piece.done}
                <CircleCheck class="h-5 w-5 shrink-0 text-success-500" aria-label="Done" />
              {:else}
                <CircleDashed class="h-5 w-5 shrink-0 text-surface-400" aria-hidden="true" />
              {/if}
              <span class="flex min-w-0 flex-1 flex-col">
                <span class="text-sm font-medium text-surface-100">{piece.label}</span>
                <span class="text-xs text-surface-400">{piece.text}</span>
              </span>
              <ChevronRight class="h-4 w-4 shrink-0 text-surface-400" aria-hidden="true" />
            </a>
          </li>
        {/each}
      </Card>
      <p class="text-xs text-surface-400">
        The world's news is in it either way. Everything else can be added or changed at any time in the
        <a href="/welcome" class="text-primary-400 no-underline hover:text-primary-300">account setup</a>.
      </p>
    </section>
  {:else if latest}
    <section class="flex flex-col gap-3" aria-labelledby="meanwhile">
      <h2 id="meanwhile" class="text-sm font-semibold text-surface-200">Meanwhile, your latest briefing</h2>
      <a href="/{latest.date}" class="block rounded-lg no-underline">
        <Card class="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-surface-800">
          <span class="flex min-w-0 flex-1 flex-col gap-1">
            <span class="text-sm font-medium text-surface-100">{fmtDay(latest.date)}</span>
            {#if latest.summary}<span class="line-clamp-2 text-xs text-surface-400">{latest.summary}</span>{/if}
          </span>
          <ChevronRight class="h-4 w-4 shrink-0 text-surface-400" aria-hidden="true" />
        </Card>
      </a>
    </section>
  {/if}
</div>
