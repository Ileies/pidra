import { drizzle } from "drizzle-orm/bun-sql";
import { relations } from "./relations";
import { isDisposableTenantTarget } from "./local-fixture-target";
import { withPipelineUser } from "./tenant";
import type { TenantId } from "./tenant-id";

// The Drizzle client (Bun SQL driver) and the re-exported schema (src/db/schema/*, source of truth
// for tables; see docs/schema-notes.md). Throws at import when DATABASE_URL is unset.
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is not set");

// Inspect the adapter's captured destination, not an environment variable that may change later.
export function usesDisposableTenantDatabase(): boolean {
  return !!connectionString && isDisposableTenantTarget(connectionString);
}

export const db = drizzle({ connection: connectionString, relations });

export * from "./schema";
