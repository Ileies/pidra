/**
 * What the signed-in account's package includes, for hiding controls it cannot use. Fetched in the
 * background by the root layout (`GET /api/account`) and remembered on the device, so nothing waits on it
 * and a reload does not flash a hidden button. Until it is known everything shows: the server refuses
 * what is not included either way.
 */
import { netJson } from "#lib/offline/net.js";
import { readStored, writeStored } from "#lib/storage.js";
import type { RouteDef } from "#lib/routes.js";
import { OWNER_PACKAGE, PACKAGES, type Package } from "$pipeline/usage/packages";

const KEY = "pidra:package";
const byId = (id: string | null): Package | null =>
  id === OWNER_PACKAGE.id ? OWNER_PACKAGE : id !== null && Object.hasOwn(PACKAGES, id) ? PACKAGES[id as keyof typeof PACKAGES] : null;

class AccountPackage {
  #current = $state<Package | null>(byId(readStored(KEY)));

  get current(): Package | null { return this.#current; }
  get assistant(): boolean { return this.#current?.agentMessages !== 0; }
  get audio(): boolean { return this.#current?.audio ?? true; }
  get news(): boolean { return this.#current?.news ?? true; }

  /** Whether a page belongs in the navigation: the chat only with an assistant. */
  shows = (route: RouteDef): boolean => this.assistant || route.href !== "/chat";

  async refresh(): Promise<void> {
    try {
      const { package: pkg } = await netJson<{ package: Package }>("/api/account");
      this.#current = pkg;
      writeStored(KEY, pkg.id);
    } catch {
      // Offline or slow: what the device remembers stays.
    }
  }

  /** On sign-out, so the next account on this device does not start with this one's package. */
  forget(): void {
    this.#current = null;
    writeStored(KEY, null);
  }
}

export const accountPackage = new AccountPackage();
