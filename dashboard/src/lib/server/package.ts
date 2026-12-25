// The signed-in account's package, for pages that hide or explain what it leaves out. Read-only: the
// package is set on `/admin`, and every limit is enforced on the bridge and in the pipeline
// (`src/usage/entitlements.ts`, whose rules this mirrors in the dashboard's own SQL).
import { userQuery } from "#lib/server/postgres.js";
import { isOwnerAccount } from "$pipeline/db/owner";
import type { TenantId } from "$pipeline/db/tenant-id";
import { DEFAULT_PACKAGE, isPackageId, OWNER_PACKAGE, PACKAGES, type Package } from "$pipeline/usage/packages";

export async function loadPackage(user: TenantId): Promise<Package> {
  if (isOwnerAccount(user)) return OWNER_PACKAGE;
  const [row] = await userQuery(user)<{ package: string }>`SELECT package FROM public.user_settings WHERE user_id = ${user}`;
  return PACKAGES[isPackageId(row?.package) ? row.package : DEFAULT_PACKAGE];
}
