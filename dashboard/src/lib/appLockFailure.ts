/**
 * What to do after a failed PIN check (`UnlockResult` in `appLock.svelte.ts`), shared by the lock
 * screen and the Settings switch. Kept apart from `appLock.svelte.ts` so that module stays free of
 * navigation and the mirror.
 */
import { goto } from "$app/navigation";
import { appLock, type UnlockResult } from "#lib/appLock.svelte.js";
import { offline } from "#lib/offline/state.svelte.js";

export async function handleUnlockFailure(result: Extract<UnlockResult, { ok: false }>): Promise<void> {
  if (result.signedOut) {
    // The server revoked the session: the same as a logout, the mirrored copy goes too.
    appLock.forget();
    await offline.clearAll().catch(() => {});
    await goto("/login", { invalidateAll: true });
  } else if (result.wipeOffline) {
    // Offline attempts ran out: the app stays locked, without its offline copy.
    await offline.clearAll().catch(() => {});
  }
}
