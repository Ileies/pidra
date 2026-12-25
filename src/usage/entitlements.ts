// Which package an account is on, and the refusal for what it leaves out. `packages.ts` holds the packages;
// spend and message limits are enforced in `account-budget.ts`. Only an operator path (`/admin`,
// `bun run account package`) may call `setPackage`.
import { eq, sql } from "drizzle-orm";
import { isOwnerAccount } from "../db/owner";
import { userSettings } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import type { TenantId } from "../db/tenant-id";
import { HttpError } from "../util/errors";
import { DEFAULT_PACKAGE, isPackageId, OWNER_PACKAGE, PACKAGES, type Package, type PackageId } from "./packages";

export async function loadPackage(user: TenantId): Promise<Package> {
  if (isOwnerAccount(user)) return OWNER_PACKAGE;
  const [row] = await withPipelineUser(user, (tx) => tx.select({ id: userSettings.package })
    .from(userSettings).where(eq(userSettings.userId, user)).limit(1));
  return PACKAGES[isPackageId(row?.id) ? row.id : DEFAULT_PACKAGE];
}

export async function setPackage(user: TenantId, id: PackageId): Promise<void> {
  await withPipelineUser(user, (tx) => tx.insert(userSettings).values({ userId: user, package: id })
    .onConflictDoUpdate({ target: userSettings.userId, set: { package: id, updatedAt: sql`now()` } }));
}

const REFUSAL = {
  audio: "Listening to a briefing is not part of your package.",
  assistant: "The assistant is not part of your package.",
} as const;

export const notIncluded = (feature: keyof typeof REFUSAL) => new HttpError(REFUSAL[feature], 403);

/** Throws a 403 when `user`'s package has no audio. */
export async function assertAudioIncluded(user: TenantId): Promise<void> {
  if (!(await loadPackage(user)).audio) throw notIncluded("audio");
}
