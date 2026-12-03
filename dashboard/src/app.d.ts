declare global {
  namespace App {
    interface Error {
      /**
       * Set when the request behind the error never reached pronix. Comes
       * from `net.ts`, either as a field of a synthetic `__data.json` answer or through
       * `handleError` in `hooks.client.ts`, and is what `+error.svelte` branches on.
       */
      offline?: boolean;
    }
    interface Locals {
      /** Set by the auth gate in `hooks.server.ts`. Null on every publicly-allowlisted path. */
      session: { id: string; user: import("$pipeline/db/tenant-id").TenantId } | null;
      /** Explicit dev-only route scope after verifying the real staged session cookie. */
      fixtureTenantSession?: import("#lib/server/session-resolution.js").ResolvedSession;
      /** Verified isolation of the local sign-in route, not a user session. */
      fixtureBetaAccounts?: ReadonlySet<import("$pipeline/db/tenant-id").TenantId>;
      fixtureTenantLogin?: ReadonlyMap<string, import("$pipeline/db/tenant-id").TenantId>;
    }
  }
}

export {};
