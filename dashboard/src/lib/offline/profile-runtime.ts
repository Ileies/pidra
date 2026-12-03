// Browser runtime used only by the separately opted-in loopback fixture. Never opens the
// single-owner database, starts the legacy queue/worker, or changes the previous browser's data.
import { browser } from "$app/env";
import type { Keyed } from "#lib/mirror/types.js";
import { invalidateMirror, mirrorKey, MIRROR_STORES, type MirrorStore } from "./deps.js";
import type { Intent } from "./intents.js";
import { BUDGET, net, NetError, probe } from "./net.js";
import { OfflineProfileStore, type ActiveProfile } from "./profile-db.js";
import { localProfileMode } from "./profile-mode.js";
import { isProfileNote, profileNoteRequest } from "./profile-notes.js";
import { drainActiveProfile } from "./profile-outbox.js";
import { acceptProfileSnapshot, PROFILE_HEADER, profileMatchesVerifiedUser, profileRequestHeaders, refreshVerifiedProfile } from "./profile-transport.js";

export type { ActiveProfile };
export type ProfileState = { profile: ActiveProfile | null; phase: "starting" | "active" | "locked" };
type Depends = (...keys: ReturnType<typeof mirrorKey>[]) => void;
const PROFILE = "/api/offline/profile";
const SNAPSHOT = "/api/offline/snapshot";
const SYNC_LOCK = "pidra-local-profile-sync";
const listeners = new Set<(state: ProfileState) => void>();
let state: ProfileState = { profile: null, phase: "starting" };
let db: OfflineProfileStore | undefined;
let bus: BroadcastChannel | undefined;
let inFlight: Promise<void> | undefined;
let resync = false;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let started = false;

function store() { return db ??= new OfflineProfileStore(); }

export function sameProfile(a: ActiveProfile | null | undefined, b: ActiveProfile | null | undefined): boolean {
  return !!a && !!b && a.user === b.user && a.epoch === b.epoch;
}

function set(next: ProfileState): void {
  state = next;
  for (const listener of listeners) listener(next);
}

export function subscribeProfile(listener: (state: ProfileState) => void): () => void {
  listeners.add(listener);
  listener(state);
  return () => listeners.delete(listener);
}

function changed() { return invalidateMirror(["status", ...MIRROR_STORES]); }
function notify() { bus?.postMessage("changed"); void changed(); }

async function stopShowing(wanted: ActiveProfile, clearLease: boolean): Promise<void> {
  if (sameProfile(state.profile, wanted)) {
    set({ profile: null, phase: "locked" });
    clearTimeout(expiryTimer);
  }
  if (clearLease && await store().unbind(wanted)) notify();
  else void changed();
}

async function checkTab(expected = state.profile): Promise<ActiveProfile | null> {
  if (!expected || !sameProfile(state.profile, expected)) return null;
  if (sameProfile(await store().resume(), expected) && sameProfile(state.profile, expected)) return expected;
  await stopShowing(expected, false);
  return null;
}

async function armExpiry(expected: ActiveProfile): Promise<void> {
  const expiry = await store().expiresAt(expected);
  if (!sameProfile(state.profile, expected)) return;
  clearTimeout(expiryTimer);
  if (expiry === null) { await stopShowing(expected, false); return; }
  expiryTimer = setTimeout(() => {
    if (expiry <= Date.now()) void stopShowing(expected, true);
    else void armExpiry(expected);
  }, Math.min(Math.max(1, expiry - Date.now()), 2_147_483_647));
}

async function bootstrap(): Promise<void> {
  const prior = await store().resume();
  let authenticated = false;
  let sourceChanged = false;
  let transportOffline = !navigator.onLine;
  const candidate = navigator.onLine
    ? await refreshVerifiedProfile(store(), async () => {
        const response = await net(PROFILE, { cache: "no-store" }, { budgetMs: BUDGET.probe }).catch((error: unknown) => {
          transportOffline = error instanceof NetError && error.kind === "offline";
          throw error;
        });
        authenticated = response.ok && response.headers.has(PROFILE_HEADER);
        sourceChanged = response.status === 401;
        if (response.ok && !authenticated) throw new Error("Unverified profile");
        return response;
      })
    : prior;
  // A new *online* tab must not show the preceding account while its cookie is unknown. An
  // already-established tab, or a known-offline reopen, may retain its still-valid lease.
  const active = (transportOffline || authenticated) ? candidate : null;
  if (!active || !sameProfile(active, await store().resume())) {
    set({ profile: null, phase: "locked" });
    if (sourceChanged) notify(); else void changed();
    return;
  }
  set({ profile: active, phase: "active" });
  if (!sameProfile(prior, active)) notify(); else void changed();
  await armExpiry(active);
  if (navigator.onLine) kick();
}

export function startProfileRuntime(): void {
  if (!browser || !localProfileMode || started) return;
  started = true;
  if ("BroadcastChannel" in globalThis) {
    bus = new BroadcastChannel("pidra-local-profile");
    bus.addEventListener("message", () => { void checkTab().then(() => changed()); });
  }
  window.addEventListener("online", () => kick());
  window.addEventListener("pageshow", () => kick());
  document.addEventListener("visibilitychange", () => { if (!document.hidden) kick(); });
  setInterval(() => { if (!document.hidden) kick(); }, 30_000);
  void bootstrap().catch(() => set({ profile: null, phase: "locked" }));
}

const USER_PATH = /^\/api\/(?:extractions(?:\/[^/]+\/raw)?|search|pipeline\/status|notifications\/report-read\/\d{4}-\d{2}-\d{2}|notes(?:\/[\da-f-]+(?:\/restore)?)?)$/i;

async function requestAs(expected: ActiveProfile, path: string, init: RequestInit = {}, budgetMs: number = BUDGET.interactive): Promise<Response> {
  if (!await checkTab(expected)) throw new Error("This tab's profile changed. Reopen the page.");
  const headers = new Headers(init.headers);
  for (const [key, value] of profileRequestHeaders(expected)) headers.set(key, value);
  const reply = await net(path, { ...init, headers, cache:"no-store" }, { budgetMs });
  if (reply.status === 401 || (reply.status === 409 && !reply.headers.has(PROFILE_HEADER))) {
    await stopShowing(expected, true);
    throw new Error("This tab's profile changed. Reopen the page.");
  }
  if (!await checkTab(expected)) throw new Error("This tab's profile changed. Reopen the page.");
  // A transient DB failure intentionally has no profile marker and must not clear a device copy.
  if (reply.status !== 503 && !profileMatchesVerifiedUser(reply.headers, expected.user)) throw new Error("Unverified profile response");
  return reply;
}

export async function profileRequest(path: string, init?: RequestInit): Promise<Response> {
  const expected = state.profile;
  const url = new URL(path, location.origin);
  if (!localProfileMode || !expected || url.origin !== location.origin || !USER_PATH.test(url.pathname)) {
    throw new Error("This operation is not available for the local profile.");
  }
  return requestAs(expected, url.pathname + url.search, init);
}

export async function profileRows<T extends Keyed>(bucket: MirrorStore, expected = state.profile): Promise<T[]> {
  return expected && await checkTab(expected) ? store().readRows<T>(expected, bucket) : [];
}

export async function profileLocalView(depends: Depends, ...buckets: MirrorStore[]) {
  depends(mirrorKey("status"), ...buckets.map(mirrorKey));
  const profile = await checkTab();
  return { profile, ready: !!profile && await store().snapshotReady(profile) };
}

export async function profilePending(expected: ActiveProfile | null, failed = false): Promise<Intent[]> {
  return expected && await checkTab(expected) ? store().pending<Intent>(expected, Date.now(), failed ? "failed" : "queued") : [];
}

export async function queueProfileNote(intent: Intent, expected: ActiveProfile): Promise<boolean> {
  if (!localProfileMode || !isProfileNote(intent) || !await checkTab(expected)) return false;
  if (!await store().append(expected, intent)) return false;
  notify();
  kick();
  return true;
}

async function sync(expected: ActiveProfile): Promise<void> {
  const run = async () => {
    if (!await checkTab(expected)) return;
    if (!navigator.onLine || !await probe()) return;
    try {
      const verified = await requestAs(expected, PROFILE, {}, BUDGET.probe);
      if (!verified.ok) return;
      // Update expiry only for this same verified account and this exact generation.
      const lease = await verified.json() as { user?: unknown; expiresAt?: number };
      if (lease.user !== expected.user || !Number.isSafeInteger(lease.expiresAt)) return;
      if (!await store().bind(expected.epoch, {user:expected.user, expiresAt:lease.expiresAt!})) return;
      await armExpiry(expected);
      await drainActiveProfile(store(), expected, (intent) => {
        if (!isProfileNote(intent)) throw new Error("Not a profile note.");
        const [path, init] = profileNoteRequest(intent);
        return requestAs(expected, path, init);
      });
      const reply = await requestAs(expected, SNAPSHOT, {}, BUDGET.sync);
      if (await acceptProfileSnapshot(store(), expected, reply)) notify();
    } catch { /* Offline and temporary failures keep this account's verified device copy. */ }
  };
  await (navigator.locks?.request(SYNC_LOCK, run) ?? run());
}

function kick(): void {
  const expected = state.profile;
  if (!expected) return;
  if (inFlight) { resync = true; return; }
  inFlight = sync(expected).catch(() => {}).finally(() => {
    inFlight = undefined;
    if (resync) { resync = false; kick(); }
  });
}

/** The scoped report status can request a pull, but never rebind/reload a locked tab. */
export function refreshLocalProfileMirror(): void {
  if (localProfileMode && state.profile) kick();
}

export function retryLocalProfile(): void {
  if (state.phase === "locked") location.reload(); // A previously pinned tab never silently switches.
  else kick();
}
