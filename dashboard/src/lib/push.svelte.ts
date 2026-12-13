/**
 * Web Push subscription state for this device, held globally.
 *
 * `push.start()` runs once from `startClient` so the browser's answer (service worker ready,
 * current subscription) is already in by the time Settings opens; `NotifyButton` only renders
 * `push.state` and calls `toggle()`. `autoSubscribe()` follows from `startClient` once signed in and
 * subscribes (asking for permission when it is undecided) without the reader opening Settings.
 * Subscriptions are registered through `/api/push/subscribe`.
 */

import { jsonInit } from "#lib/http.js";
import { errMessage } from "$pipeline/util/text";
import { PUBLIC_VAPID_KEY } from "$app/env/public";
import { toasts } from "#lib/toast.svelte.js";
import { net } from "#lib/offline/net.js";
import { readStored, writeStored } from "#lib/storage.js";

/** Set once the automatic permission prompt has been tried on this device; the Settings switch stays the manual path. */
const ASKED_KEY = "pidra:push-asked";

/** iOS only grants the notification prompt from a tap, so the automatic ask waits for the first one there. */
const NEEDS_GESTURE =
  typeof navigator !== "undefined" &&
  (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1));

type PushState = "checking" | "unsupported" | "denied" | "unsubscribed" | "subscribed" | "busy";

function urlBase64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (b64.length % 4)) % 4);
  const base64 = (b64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}

class PushStore {
  state = $state<PushState>("checking");
  #started: Promise<void> = Promise.resolve();

  start(): Promise<void> {
    this.#started = this.#start();
    return this.#started;
  }

  async #start(): Promise<void> {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      this.state = "unsupported";
      return;
    }
    if (Notification.permission === "denied") {
      this.state = "denied";
      return;
    }
    const sw = await navigator.serviceWorker.ready;
    this.state = (await sw.pushManager.getSubscription()) ? "subscribed" : "unsubscribed";
  }

  /**
   * Drops this browser's subscription before a sign-out. The push endpoint belongs to the browser, not
   * the account, and the server keeps the first account that registered one, so a subscription left
   * behind would keep delivering that account's briefings to whoever signs in here next. Must run
   * while the session is still valid (the server delete needs it); never throws, because the
   * browser-side unsubscribe kills the endpoint even when the server call fails (the row is then
   * retired by the push service's 410 on the next send).
   */
  async release(): Promise<void> {
    try {
      if (!("serviceWorker" in navigator) || !("PushManager" in window)) return;
      const existing = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
      if (!existing) return;
      await net("/api/push/subscribe", jsonInit("DELETE", { endpoint: existing.endpoint })).catch(() => {});
      await existing.unsubscribe();
      this.state = "unsubscribed";
    } catch (err) {
      console.error("[push]", err);
    }
  }

  async toggle(): Promise<void> {
    this.state = "busy";
    try {
      const sw = await navigator.serviceWorker.ready;
      const existing = await sw.pushManager.getSubscription();

      if (existing) {
        await net("/api/push/subscribe", jsonInit("DELETE", { endpoint: existing.endpoint }));
        await existing.unsubscribe();
        this.state = "unsubscribed";
        toasts.show("Notifications off.");
        return;
      }

      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        this.state = "denied";
        return;
      }

      await this.#subscribe(sw);
    } catch (err) {
      console.error("[push]", err);
      this.state = "unsubscribed";
      toasts.error(errMessage(err));
    }
  }

  /**
   * Called from `startClient` on every start of a signed-in session, so notifications do not depend on
   * the reader finding the Settings switch. Permission already granted (the usual case after a logout,
   * which drops the subscription): subscribes again without a prompt. Permission still undecided: asks
   * once per device (`ASKED_KEY`), on the first tap where the browser wants a gesture (iOS). A denial
   * is never asked again. Silent on failure: the Settings switch is the manual path and reports errors.
   */
  async autoSubscribe(): Promise<void> {
    await this.#started;
    if (this.state !== "unsubscribed") return;
    try {
      if (Notification.permission === "granted") {
        await this.#subscribe(await navigator.serviceWorker.ready);
        return;
      }
      if (Notification.permission !== "default" || readStored(ASKED_KEY)) return;
      if (NEEDS_GESTURE) {
        document.addEventListener("click", () => void this.#askOnce(), { once: true });
        return;
      }
      await this.#askOnce();
    } catch (err) {
      console.error("[push]", err);
      this.state = "unsubscribed";
    }
  }

  async #askOnce(): Promise<void> {
    if (this.state !== "unsubscribed" || readStored(ASKED_KEY)) return;
    writeStored(ASKED_KEY, "1");
    try {
      const sw = await navigator.serviceWorker.ready;
      const permission = await Notification.requestPermission();
      if (permission === "granted") await this.#subscribe(sw);
      else if (permission === "denied") this.state = "denied";
    } catch (err) {
      console.error("[push]", err);
      this.state = "unsubscribed";
    }
  }

  async #subscribe(sw: ServiceWorkerRegistration): Promise<void> {
    const sub = await sw.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(PUBLIC_VAPID_KEY),
    });
    await net("/api/push/subscribe", jsonInit("POST", sub.toJSON()));
    this.state = "subscribed";
    toasts.success("Notifications on.");
  }
}

export const push = new PushStore();
