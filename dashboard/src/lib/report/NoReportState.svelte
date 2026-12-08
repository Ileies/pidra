<script lang="ts">
  /**
   * A day with no report: the run in flight, the run that failed, or nothing at all, plus the way
   * to start one (`?/runPipeline` form action in `/[date]/+page.server.ts`, online only).
   * `polling`/`liveStatus` come from `usePipelinePoll`; `triggering` is bound back to the page,
   * which uses it to enable that polling.
   */
  import { enhance } from "$app/forms";
  import ErrorCard from "#lib/components/ErrorCard.svelte";
  import Spinner from "#lib/components/Spinner.svelte";
  import { fmtDate } from "#lib/format.js";
  import { offline } from "#lib/offline/state.svelte.js";
  import { useProfilePipelineStatus } from "./useProfilePipelineStatus.svelte.js";
  import type { StepAttempt } from "#lib/pipeline.js";

  interface Props {
    date: string;
    pipelineRun: {
      status: string;
      failedStep?: string | null;
      durationMs?: number | null;
      stepErrors?: StepAttempt[];
    } | null;
    polling: boolean;
    liveStatus: string | null;
    triggering: boolean;
    readOnly?: boolean;
    /** The account has never had a briefing on any day: a new account, so say how to get the first one. */
    firstRun?: boolean;
  }

  let { date, pipelineRun, polling, liveStatus, triggering = $bindable(), readOnly = false, firstRun = false }: Props = $props();
  const scoped = useProfilePipelineStatus(() => readOnly ? date : null);
  const stagedRun = $derived(scoped.result?.run);
</script>

<div class="flex flex-col items-center gap-5 pt-10 text-center text-surface-300">
  {#if readOnly && scoped.result?.hasReport}
    <p role="status">The briefing is ready. Updating this device’s copy.</p>
  {:else if readOnly && stagedRun?.status === "failed"}
    <p role="status">The briefing could not be generated.</p>
  {:else if polling || (readOnly ? stagedRun?.status : pipelineRun?.status) === "running"}
    <p class="text-primary-400 text-sm inline-flex items-center gap-2">
      <Spinner label="Pipeline running" />
      The pipeline is running{liveStatus && liveStatus !== "running" ? ` (${liveStatus})` : ""}.{!readOnly ? " This page updates itself." : ""}
    </p>
  {:else if !readOnly && pipelineRun?.status === "failed"}
    <ErrorCard step={pipelineRun.failedStep} durationMs={pipelineRun.durationMs} attempts={pipelineRun.stepErrors} />
  {:else if firstRun && !readOnly}
    <div class="flex flex-col items-center gap-2 max-w-prose">
      <p class="text-surface-100">Your first briefing has not been made yet.</p>
      <p class="text-xs text-surface-400">
        It is written from your mail, your sources and the news. It reads better once PIDRA knows a
        little about you, so set up your account first, or run it right away.
      </p>
      <a href="/welcome" class="text-sm text-primary-400 no-underline hover:text-primary-300">Set up your account →</a>
    </div>
  {:else}
    <p>No report for {fmtDate(date)}.</p>
  {/if}

  <!-- A run that failed or produced nothing is exactly when the reader wants to know what did
       arrive, so the link is here too and not only on the stats bar. -->
  {#if !readOnly && !firstRun}
    <a href="/{date}/triage" class="text-xs text-primary-400 no-underline hover:text-primary-300">
      See what was ingested on this day →
    </a>
  {/if}

  {#if !readOnly && !triggering && !polling && pipelineRun?.status !== "running"}
    <form
      method="POST"
      action="?/runPipeline"
      use:enhance={() => {
        triggering = true;
        return async ({ update }) => {
          await update();
          triggering = false;
        };
      }}
    >
      <button type="submit" disabled={offline.isOffline} class="btn btn-lg btn-primary">
        {pipelineRun?.status === "failed" ? "Retry" : firstRun ? "Run my first briefing" : "Run pipeline now"}
      </button>
    </form>
    {#if offline.isOffline}
      <p class="text-xs text-surface-400">Running the pipeline needs the connection.</p>
    {/if}
  {/if}
</div>
