// Reference stores shared by the tenant snapshot, all read by explicit account and no server cache.
import { userQuery } from "#lib/server/postgres.js";
import { loadTenantHarvestDocument } from "#lib/server/contextHarvest.js";
import type { MirroredContextDoc } from "#lib/offline/repo.js";
import type { MirroredContact, MirroredCorrection, MirroredTopic } from "#lib/mirror/types.js";
import type { TenantId } from "$pipeline/db/tenant-id";

export async function tenantReferenceStores(user: TenantId) {
  const [contacts, topics, corrections, [counts], harvest] = await Promise.all([
    userQuery(user)<MirroredContact>`
      SELECT id, identifier, name, relationship, coalesce(priority, 'normal') AS priority,
             context_notes AS "contextNotes", first_seen::text AS "firstSeen", updated_at AS "updatedAt",
             coalesce(locked, false) AS locked, coalesce(email_count, 0) AS "emailCount"
      FROM public.contacts WHERE user_id = ${user} AND removed_at IS NULL
      ORDER BY id
    `,
    userQuery(user)<MirroredTopic>`
      SELECT id, headline, domain, running_summary AS "runningSummary", first_seen::text AS "firstSeen",
             last_updated::text AS "lastUpdated", coalesce(status, 'active') AS status,
             coalesce(update_count, 1) AS "updateCount", coalesce(sources, '{}') AS sources
      FROM public.active_topics WHERE user_id = ${user}
      ORDER BY id
    `,
    userQuery(user)<MirroredCorrection>`
      SELECT id, target_kind, target_key, operation, statement, supersedes_text, rationale, source, created_at
      FROM public.context_corrections WHERE user_id = ${user} AND status = 'active'
      ORDER BY created_at DESC, id DESC
    `,
    userQuery(user)<MirroredContextDoc["counts"]>`
      SELECT
        (SELECT count(*) FROM public.contacts WHERE user_id = ${user} AND removed_at IS NULL)::int AS contacts,
        (SELECT count(*) FROM public.context_builder_indexed_items WHERE user_id = ${user} AND source = 'email')::int AS indexed_email,
        (SELECT count(*) FROM public.context_builder_indexed_items WHERE user_id = ${user} AND source = 'keep')::int AS indexed_keep
    `,
    loadTenantHarvestDocument(user),
  ]);
  return { contacts, topics, corrections, contextDoc: [{ id: "current", ...harvest, corrections, counts }] };
}
