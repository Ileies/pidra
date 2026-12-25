// Where the app keeps what it writes at runtime: the Keep token and the log of a Context Builder run
// started from the dashboard. Role: the single resolver for DATA_DIR on the root side.
import { resolve } from "node:path";
import { isOwnerAccount } from "../db/owner";
import type { TenantId } from "../db/tenant-id";

/**
 * The app root: the repo checkout locally, `/var/www/pidra` on pronix. In the source tree it is two
 * levels up from this file (`src/config/`). The server bundles sit directly in the root on pronix,
 * so `scripts/build-server.ts` defines `process.env.PIDRA_BUNDLE` at build time and the root is the
 * bundle's own directory. Bun substitutes `import.meta.dir` with that directory at run time.
 */
export const PROJECT_ROOT = process.env.PIDRA_BUNDLE ? import.meta.dir : resolve(import.meta.dir, "../..");

/**
 * `DATA_DIR` is absolute on pronix (`/var/lib/pidra`, set in the unit) and defaults to `./data` in
 * the checkout. A relative value resolves against the repo root, not the cwd: the dashboard runs
 * from `dashboard/`, the bridge and the jobs from the root, and they must agree on one directory.
 * The dashboard resolves it the same way (dashboard/src/lib/server/contextBuilder.ts).
 */
export const DATA_DIR = resolve(PROJECT_ROOT, process.env.DATA_DIR ?? "data");
export const CONTEXT_BUILDER_DIR = resolve(DATA_DIR, "context-builder");

/**
 * The Context Builder's files for one account: the owner keeps the original directory, every other
 * account gets `accounts/<id>` beneath it, so two accounts never share a log.
 * The dashboard resolves the same paths (dashboard/src/lib/server/contextBuilder.ts).
 */
export function contextBuilderDirFor(user: TenantId): string {
  return isOwnerAccount(user) ? CONTEXT_BUILDER_DIR : resolve(CONTEXT_BUILDER_DIR, "accounts", user);
}
