<script lang="ts">
  // Root shell: Navbar/ServerStatus/TabBar, FirstSync (empty mirror), and singletons that outlive
  // navigation (Assistant, CommandPalette, ReportPlayer, SyncSheet, Toast, Shortcuts). The chrome is
  // gated on `loggedIn`; `startClient` (`$lib/startClient.ts`) boots the client services (pwa, theme, offline).
  import "../app.css";
  import { browser } from "$app/env";
  import { page } from "$app/state";
  import type { Attachment } from "svelte/attachments";
  import Navbar from "#lib/components/Navbar.svelte";
  import ServerStatus from "#lib/components/ServerStatus.svelte";
  import TabBar from "#lib/components/TabBar.svelte";
  import Toast from "#lib/components/Toast.svelte";
  import CommandPalette from "#lib/components/CommandPalette.svelte";
  import Shortcuts from "#lib/components/Shortcuts.svelte";
  import Assistant from "#lib/assistant/Assistant.svelte";
  import { assistant } from "#lib/assistant/state.svelte.js";
  import ReportPlayer from "#lib/report/ReportPlayer.svelte";
  import { reportPlayer } from "#lib/report/player.svelte.js";
  import SyncSheet from "#lib/offline/SyncSheet.svelte";
  import FirstSync from "#lib/offline/FirstSync.svelte";
  import { navBadges } from "#lib/navBadges.svelte.js";
  import { accountPackage } from "#lib/accountPackage.svelte.js";
  import { poll } from "#lib/offline/poll.js";
  import { navigating } from "$app/state";
  import { beforeNavigate } from "$app/navigation";
  import { MIRRORED_ROUTES } from "#lib/offline/tiers.js";
  import { navOrigin } from "#lib/navOrigin.svelte.js";
  import { startClient } from "#lib/startClient.js";
  import { appLock } from "#lib/appLock.svelte.js";
  import AppLockOverlay from "#lib/components/AppLock.svelte";

  import { localProfileMode } from "#lib/offline/profile-mode.js";
  import LocalProfileShell from "#lib/offline/LocalProfileShell.svelte";

  let { children } = $props();

  beforeNavigate(({ from, to, type }) => {
    if (localProfileMode || !from || !to || type === "leave") return;
    navOrigin.record({ url: from.url, routeId: from.route.id }, to.url);
  });

  /**
   * Whether to show the logged-in chrome (navbar, tab bar, assistant, command palette). Read
   * straight from `pidra_ui` - a non-`httpOnly` companion to the real session cookie
   * (`$lib/server/auth.ts`) - rather than from a `+layout.server.ts` load: a server load on the
   * root layout is inherited by every route, including the offline-first mirrored ones, which
   * must never wait on a network round trip (CLAUDE.md, offline mode). The cookie carries no
   * authority; `hooks.server.ts` still gates every route server-side. Re-read on every navigation
   * (`page.url` as the dependency) because login/logout is an SPA `goto`, not a full reload.
   */
  const loggedIn = $derived.by(() => {
    void page.url;
    return browser && document.cookie.split("; ").includes("pidra_ui=1");
  });

  // The app lock (`$lib/appLock.svelte.ts`): while it shows, the whole app is inert and invisible
  // underneath, not unmounted, so a chat turn or the player survives the lock. `hooks.server.ts`
  // hides a signed-in document with `data-applock` until this has decided.
  const lockShown = $derived(loggedIn && appLock.enabled && (appLock.locked || appLock.covered));
  $effect(() => document.documentElement.removeAttribute("data-applock"));

  // A mirrored page whose load found the mirror empty: first launch, or right after "Clear offline
  // data". Decided from the load's own answer, so the first frame is already the right one.
  const firstSync = $derived(page.data.mirrorEmpty === true);

  // Whenever the page's data reloads - a navigation, or a form action's invalidation - the badge
  // counts may have moved. Read `page.data` so the effect re-runs on each reload; the fetch itself
  // is background and throttled, and nothing waits for it. Signed out there is nothing to count,
  // only a 401.
  $effect(() => {
    void page.data;
    if (!localProfileMode && loggedIn) void navBadges.refresh();
  });

  // Once per signed-in session of the page; a package changes rarely, and the next load picks it up.
  $effect(() => {
    if (localProfileMode) return;
    if (loggedIn) void accountPackage.refresh();
  });

  // Live badges while the app sits open. A push makes the worker pull the snapshot and announce
  // `pidra:mirror-changed`; that and a slow poll (paused while hidden or offline, ticking again on
  // return to the tab) each re-count, so a report arriving mid-read no longer waits for a navigation.
  $effect(() => {
    if (localProfileMode || !loggedIn) return;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "pidra:mirror-changed") void navBadges.refresh({ force: true });
    };
    navigator.serviceWorker?.addEventListener("message", onMessage);
    const stopPoll = poll(() => navBadges.refresh(), 60_000);
    return () => {
      navigator.serviceWorker?.removeEventListener("message", onMessage);
      stopPoll();
    };
  });

  $effect(() => { if (!localProfileMode) startClient(loggedIn); });

  // The player outlives route changes, but not the session: logging out ends the audio.
  $effect(() => {
    if (!localProfileMode && !loggedIn && reportPlayer.open) reportPlayer.close();
  });

  // The chat owns the viewport and scrolls inside its own panes; every other page scrolls whole.
  // `dvh`, not `vh`: mobile browser chrome makes 100vh taller than the visible area, which put
  // the chat composer under the URL bar.
  const fullHeight = $derived(page.route.id === "/chat");

  let moreOpen = $state(false);
  let searchOpen = $state(false);

  /**
   * Publish the real header height as `--header-h`. Every sticky element references it instead of
   * a hard-coded `top-14`, which is wrong when the mobile header wraps.
   * Re-runs when `loggedIn` flips, because the header only exists while the logged-in chrome does.
   */
  const publishHeaderHeight: Attachment<HTMLDivElement> = (shell) => {
    void loggedIn;
    const header = shell.querySelector<HTMLElement>("[data-app-header]");
    if (!header) return;

    const publish = () => shell.style.setProperty("--header-h", `${header.offsetHeight}px`);
    publish();

    const observer = new ResizeObserver(publish);
    observer.observe(header);
    return () => observer.disconnect();
  };
</script>

{#if localProfileMode && page.route.id === "/login" && page.data.fixtureSignIn === true}
  {@render children?.()}
  <Toast />
{:else if localProfileMode}
  <LocalProfileShell {children} />
{:else}
<div class="contents" class:invisible={lockShown} inert={lockShown}>
<!-- Navbar lives here, above the swapped-out page, so navigating never unmounts the header. -->
<div {@attach publishHeaderHeight} class="flex flex-col {fullHeight ? 'h-dvh' : 'min-h-dvh'}">
  <!-- Only a server load is worth a bar: a mirrored page renders from IndexedDB in milliseconds,
       and the bar only flashed there. Its first-sync wait has its own screen. -->
  {#if navigating.to && !MIRRORED_ROUTES.has(navigating.to.route.id ?? "")}
    <div class="fixed inset-x-0 top-0 z-50 h-0.5 overflow-hidden" role="status" aria-label="Loading">
      <div class="h-full w-1/3 animate-[loadbar_1.1s_ease-in-out_infinite] bg-primary-400"></div>
    </div>
  {/if}

  <a
    href="#main-content"
    class="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:m-2 focus:rounded focus:bg-surface-800 focus:px-3 focus:py-2 focus:text-sm focus:text-surface-50"
  >
    Skip to content
  </a>

  {#if loggedIn}
    <Navbar />
    <ServerStatus />
  {/if}

  <div id="main-content" class="flex flex-1 flex-col min-h-0">
    {#if firstSync}
      <FirstSync />
    {:else}
      {@render children?.()}
    {/if}
  </div>
</div>

{#if loggedIn}
  <TabBar open={moreOpen} onOpenChange={(open) => (moreOpen = open)} />
{/if}

<!-- One instance each for the whole app, so a turn survives navigation. Gated like the navbar:
     both reach account data that a logged-out visitor should not have. -->
{#if loggedIn}
  {#if accountPackage.assistant}<Assistant />{/if}
  <CommandPalette open={searchOpen} onOpenChange={(open) => (searchOpen = open)} />
{/if}
<!-- Mounted here, not on the report page, so a briefing keeps playing across route changes. -->
{#if loggedIn}
  <ReportPlayer />
{/if}
<SyncSheet />
<Toast />
<!-- Every global key binding lives in one component, which is how the Ctrl+K collision between
     search and the assistant stays settled rather than re-emerging. -->
<Shortcuts onOpenSearch={() => (searchOpen = true)} onToggleAssistant={() => { if (accountPackage.assistant) assistant.toggle(); }} />
</div>
{#if lockShown}
  <AppLockOverlay />
{/if}
{/if}
