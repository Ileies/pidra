// Tenant-scoped report reference lookup. The existing singleton snapshot does not call it;
// switch only alongside its authenticated owner, scoped report queries and per-user cache.
import { requireTenantId, type TenantId } from "../../../../src/db/tenant-id";
import { isUuid } from "../../../../src/util/ids";
import { userQuery } from "./postgres";

/** Only references to this reader's own extractions survive. Model-supplied IDs are untrusted;
 * identical advertised refs must resolve differently for distinct readers, even before RLS cutover.
 * Historical unowned rows are never interpreted as shared content. */
export async function resolveTenantReportRefs(user: TenantId, candidates: readonly string[]): Promise<Set<string>> {
  const tenant = requireTenantId(user);
  const refs = [...new Set(candidates.filter(isUuid))];
  if (!refs.length) return new Set();
  const ids = [...new Set(refs.map((ref) => ref.toLowerCase()))];
  const rows = await userQuery(tenant)<{ id: string }>`
    SELECT id::text AS id FROM public.extractions
    WHERE user_id = ${tenant}::uuid AND id = ANY(${ids}::uuid[])`;
  const valid = new Set(rows.map(({ id }) => id));
  // renderReport checks the spelling the model supplied, including uppercase UUIDs.
  return new Set(refs.filter((ref) => valid.has(ref.toLowerCase())));
}
