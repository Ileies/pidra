/**
 * App lock: an opt-in, per-device setting (off by default, which leaves the PIN at login only). When
 * on, the PIN is asked on every open of the installed app (a cold start, a reload, a return from the
 * background after `GRACE_MS`), not only at login. A client-side gate: the mirrored pages render from IndexedDB with no
 * server round trip (docs/offline-mode.md), so the check has to work offline too.
 *
 * Online the PIN is checked by `POST /api/auth/pin/unlock` (five wrong ones revoke the session).
 * Every success also stores a salted PBKDF2 verifier on this device, which is all an offline
 * unlock can compare against. It is no protection against someone with browser storage access,
 * who can read the mirror anyway; the lock guards the unlocked-phone case.
 *
 * The overlay is `AppLock.svelte`, mounted by the root layout.
 */
import { browser } from "$app/env";
import { jsonInit } from "#lib/http.js";
import { net, NetError } from "#lib/offline/net.js";
import { readStored, writeStored } from "#lib/storage.js";

/** A return to the app within this long of leaving it does not ask again (an app switch, a notification shade). */
export const GRACE_MS = 30_000;

/** Stored value `"on"` enables the lock on this device; absent (or anything else, such as the old `"off"`) means off. */
const ENABLED_KEY = "pidra:app-lock";
const VERIFIER_KEY = "pidra:app-lock-verifier";
/** sessionStorage hand-off so a reload the app itself triggers (an update) does not ask twice. */
const HANDOFF_KEY = "pidra:app-lock-handoff";
const HANDOFF_MAX_MS = 30_000;
const PBKDF2_ITERATIONS = 210_000;

/** Wrong offline PINs allowed before the offline check and the mirror are deleted. */
const LOCAL_MAX_FAILURES = 5;
/** Persisted, so closing and reopening the app does not reset the count. Cleared by a right PIN and by `forget`. */
const FAILURES_KEY = "pidra:app-lock-failures";

/**
 * A failure carries what the caller must do about it (`handleUnlockFailure` in `appLockFailure.ts`):
 * `signedOut` - the server revoked the session; `wipeOffline` - the offline attempts ran out, so the
 * offline PIN check is gone and the mirror must be cleared. Either way the app is still locked.
 */
export type UnlockResult = { ok: true } | { ok: false; error: string; signedOut?: boolean; wipeOffline?: boolean };

interface Verifier {
  salt: string;
  hash: string;
  iterations: number;
}

const toB64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const fromB64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function derive(pin: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return toB64(new Uint8Array(bits));
}

function readVerifier(): Verifier | null {
  try {
    const raw = readStored(VERIFIER_KEY);
    const parsed = raw ? (JSON.parse(raw) as Partial<Verifier>) : null;
    return parsed && typeof parsed.salt === "string" && typeof parsed.hash === "string" && typeof parsed.iterations === "number"
      ? (parsed as Verifier)
      : null;
  } catch {
    return null;
  }
}

class AppLock {
  /** The device setting. Default off; read from storage at module load so the first frame is already right. */
  enabled = $state(false);
  /** Every document load starts locked; only a PIN (or a fresh login) clears it. */
  locked = $state(true);
  /** Left to the background: the overlay hides the content for the app switcher, and asks for the PIN on return after `GRACE_MS`. */
  covered = $state(false);
  #hiddenAt = 0;

  constructor() {
    if (!browser) return;
    this.enabled = readStored(ENABLED_KEY) === "on";
    this.#takeHandoff();
    document.addEventListener("visibilitychange", () => this.#onVisibility());
    // A page restored from the back-forward cache never reloaded, so it never re-locked.
    addEventListener("pageshow", (event: PageTransitionEvent) => {
      if (event.persisted) this.locked = true;
    });
  }

  #takeHandoff(): void {
    try {
      const at = Number(sessionStorage.getItem(HANDOFF_KEY));
      sessionStorage.removeItem(HANDOFF_KEY);
      if (at && Date.now() - at < HANDOFF_MAX_MS) this.locked = false;
    } catch {
      // No sessionStorage: the reload asks for the PIN, which is the safe side.
    }
  }

  #onVisibility(): void {
    if (document.visibilityState === "hidden") {
      this.#hiddenAt = Date.now();
      this.covered = true;
      return;
    }
    if (this.#hiddenAt && Date.now() - this.#hiddenAt >= GRACE_MS) this.locked = true;
    this.#hiddenAt = 0;
    this.covered = false;
  }

  /** Call right before a reload the app starts itself, so it does not ask for the PIN twice. */
  keepUnlockedForReload(): void {
    try {
      sessionStorage.setItem(HANDOFF_KEY, String(Date.now()));
    } catch {
      // Ignored: see takeHandoff.
    }
  }

  /** The PIN was just checked by the login flow: unlock and remember it for offline unlocks. */
  async markSignedIn(pin: string): Promise<void> {
    if (this.enabled) await this.#remember(pin);
    this.locked = false;
  }

  /** Checks the PIN and unlocks on success. */
  async unlock(pin: string): Promise<UnlockResult> {
    const result = await this.#check(pin, true);
    if (result.ok) this.locked = false;
    return result;
  }

  /**
   * Turns the lock on or off for this device after a PIN check, so a borrowed unlocked app cannot
   * switch it off. The verifier is kept only while the lock is on. Turning it on leaves the app
   * unlocked for the session in progress: the PIN was just entered.
   */
  async setEnabled(on: boolean, pin: string): Promise<UnlockResult> {
    const result = await this.#check(pin, on);
    if (!result.ok) return result;
    this.enabled = on;
    writeStored(ENABLED_KEY, on ? "on" : null);
    if (on) this.locked = false;
    else writeStored(VERIFIER_KEY, null);
    return result;
  }

  /** Logout: the verifier goes with the session. The on/off choice stays, it is the device's. */
  forget(): void {
    writeStored(VERIFIER_KEY, null);
    writeStored(FAILURES_KEY, null);
    this.locked = true;
  }

  async #check(pin: string, remember: boolean): Promise<UnlockResult> {
    try {
      const res = await net("/api/auth/pin/unlock", jsonInit("POST", { pin }));
      const body = (await res.json().catch(() => null)) as { error?: string; signedOut?: boolean } | null;
      if (res.ok) {
        writeStored(FAILURES_KEY, null);
        if (remember) await this.#remember(pin);
        return { ok: true };
      }
      return { ok: false, error: body?.error ?? `The PIN could not be checked (${res.status}).`, signedOut: body?.signedOut === true };
    } catch (err) {
      if (!(err instanceof NetError)) throw err;
      return this.#checkLocal(pin);
    }
  }

  async #checkLocal(pin: string): Promise<UnlockResult> {
    const verifier = readVerifier();
    if (!verifier) return { ok: false, error: "Needs the connection to check the PIN once on this device." };
    const hash = await derive(pin, fromB64(verifier.salt), verifier.iterations);
    if (hash === verifier.hash) {
      writeStored(FAILURES_KEY, null);
      return { ok: true };
    }
    // No server to revoke a session offline, so the cap deletes what an offline guess can use: the
    // verifier and (through `wipeOffline`) the mirror. Unlocking then needs the server, which counts too.
    const failures = (Number(readStored(FAILURES_KEY)) || 0) + 1;
    if (failures >= LOCAL_MAX_FAILURES) {
      writeStored(VERIFIER_KEY, null);
      writeStored(FAILURES_KEY, null);
      return {
        ok: false,
        wipeOffline: true,
        error: "Too many wrong PINs. The offline copy was deleted. Connect to the internet to unlock.",
      };
    }
    writeStored(FAILURES_KEY, String(failures));
    return { ok: false, error: "Incorrect PIN." };
  }

  async #remember(pin: string): Promise<void> {
    try {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const verifier: Verifier = { salt: toB64(salt), hash: await derive(pin, salt, PBKDF2_ITERATIONS), iterations: PBKDF2_ITERATIONS };
      writeStored(VERIFIER_KEY, JSON.stringify(verifier));
    } catch {
      // No WebCrypto: offline unlock stays unavailable, the online check still works.
    }
  }
}

export const appLock = new AppLock();
