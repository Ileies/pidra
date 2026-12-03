// The shape of `src/db/index.ts` for `mock.module("../src/db", ...)`. Bun fixes a module's export names
// the first time it is mocked, so every test mocking it must offer all of them, or whichever test
// runs second fails with "Export named ... not found". Add new exports of src/db/index.ts here.
// Importing this file also names the single owner account, which `ownerUserId()` callers read.
import * as schema from "../../src/db/schema";

export const TEST_OWNER = "00000000-0000-4000-8000-0000000000b0";
process.env.PIDRA_OWNER_USER_ID ??= TEST_OWNER;

export const dbModule = (db: unknown) => ({
  ...schema,
  db,
  rawItemExists: async () => false,
  existingMessageIds: async () => new Set<string>(),
});

/**
 * `mock.module("../src/db/tenant", () => tenantModule(db))`: scoped units run straight on the recording
 * mock `db`, which stands in for the transaction.
 */
export const tenantModule = (db: unknown) => ({
  withPipelineUser: async (_user: unknown, work: (tx: unknown) => Promise<unknown>) => work(db),
});
