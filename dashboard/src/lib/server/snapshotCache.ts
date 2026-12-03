/**
 * Server-side cache for `/api/offline/snapshot` (assembly: `server/offline/snapshot.ts`; client:
 * `lib/offline/snapshot.ts`; wire type `SnapshotBody` in lib/mirror/types.ts). Without it every pull
 * would assemble and send the whole 60-day window (645 kB). Three layers, each cheaper than the next:
 *
 * 1. **The fingerprint.** One query that hashes, inside Postgres, every row the snapshot is made
 *    from; it decides whether the process's assembled snapshot is still valid. Row hashes, not
 *    `max(updated_at)`/`count`: `daily_reports` has no `updated_at`, un-rating is a delete, and a
 *    run flipping to `failed` moves no timestamp. A table feeding the snapshot MUST be added to
 *    `computeFingerprint`, or the mirror goes stale.
 * 2. **The ETag.** Hash of the assembled rows plus the build `version`; a match answers 304.
 * 3. **The delta.** If the client's ETag is in `history`, send only rows whose hash changed plus
 *    every id per store, so deletions propagate. Unknown ETag (restart, deploy) means a full
 *    snapshot, always correct, only larger.
 *
 * All state is process memory and kept per account (a delta or a 304 never crosses accounts);
 * losing it costs one full pull.
 */

import { createHash } from "node:crypto";
import { version } from "$app/env";
import { userQuery } from "#lib/server/postgres.js";
import type { Keyed, SnapshotBody } from "#lib/mirror/types.js";
import type { TenantId } from "$pipeline/db/tenant-id";

/** Newest report dates the mirror keeps. About 2 to 3 MB, far inside any storage quota. */
export const MIRROR_DAYS = 60;

export type SnapshotStores = Record<string, Keyed[]>;

type RowHashes = Record<string, Map<string, string>>;

interface Built {
  etag: string;
  stores: SnapshotStores;
  hashes: RowHashes;
}

/**
 * Reassembled at least this often even when the fingerprint still matches, so an input the
 * fingerprint does not see (the harvest document is a file on disk, not a row) is at most this
 * stale in the mirror.
 */
const MAX_AGE_MS = 10 * 60_000;
/** Versions a delta can be computed against. A phone syncs a few times a day at most. */
const HISTORY_SIZE = 8;

/** One account's process-memory state; accounts never share a built snapshot, a fingerprint or ETag history. */
interface UserCache {
  current: { fingerprint: string; builtAt: number; built: Built } | null;
  building: Promise<Built> | null;
  history: Map<string, RowHashes>;
  printed: { at: number; value: Promise<string> } | null;
}

/** Accounts kept in memory at once; the least recently created is dropped first and costs one full pull. */
const MAX_CACHED_USERS = 64;
const caches = new Map<TenantId, UserCache>();

function cacheOf(user: TenantId): UserCache {
  let cache = caches.get(user);
  if (!cache) {
    cache = { current: null, building: null, history: new Map(), printed: null };
    caches.set(user, cache);
    while (caches.size > MAX_CACHED_USERS) caches.delete(caches.keys().next().value!);
  }
  return cache;
}

/** How long a computed fingerprint answers for: the query md5s whole tables and one sync fires
 *  several requests back to back (page, worker, retry). */
const FINGERPRINT_TTL_MS = 5_000;

function fingerprint(user: TenantId, cache: UserCache): Promise<string> {
  if (cache.printed && Date.now() - cache.printed.at < FINGERPRINT_TTL_MS) return cache.printed.value;
  const value = computeFingerprint(user);
  const entry = { at: Date.now(), value };
  cache.printed = entry;
  // A failed query must not be served for the rest of the window.
  value.catch(() => {
    if (cache.printed === entry) cache.printed = null;
  });
  return value;
}

async function computeFingerprint(user: TenantId): Promise<string> {
  // `t::text` is the whole row as text, so any column change moves the hash without this list
  // having to name the columns the snapshot happens to read today.
  const [row] = await userQuery(user)<{ fp: string }>`
    WITH win AS (
      SELECT report_date FROM public.daily_reports WHERE user_id = ${user} ORDER BY report_date DESC LIMIT ${MIRROR_DAYS}
    )
    SELECT concat_ws('|',
      (SELECT md5(coalesce(string_agg(d::text, ',' ORDER BY d.report_date), ''))
         FROM public.daily_reports d WHERE d.user_id = ${user} AND d.report_date IN (SELECT report_date FROM win)),
      (SELECT md5(coalesce(string_agg(p::text, ',' ORDER BY p.started_at, p.id), ''))
         FROM public.pipeline_runs p WHERE p.user_id = ${user} AND p.run_date IN (SELECT report_date FROM win)),
      (SELECT md5(coalesce(string_agg(a::text, ',' ORDER BY a.id), ''))
         FROM public.report_actions a WHERE a.user_id = ${user} AND a.run_date IN (SELECT report_date FROM win)),
      (SELECT md5(coalesce(string_agg(nr::text, ',' ORDER BY nr.notification_key), ''))
         FROM public.notification_reads nr WHERE nr.user_id = ${user} AND nr.notification_key LIKE 'report:%'),
      (SELECT md5(coalesce(string_agg(f::text, ',' ORDER BY f.id), ''))
         FROM public.feedback_events f WHERE f.user_id = ${user} AND f.event_type IN ('explicit_plus', 'explicit_minus')),
      (SELECT count(*)::text || '/' || coalesce(max(created_at)::text, '')
         FROM public.extractions WHERE user_id = ${user}),
      (SELECT md5(coalesce(string_agg(n::text, ',' ORDER BY n.id), '')) FROM public.notes n WHERE n.user_id = ${user}),
      (SELECT count(*)::text FROM public.note_revisions WHERE user_id = ${user}),
      (SELECT count(*)::text || '/' || coalesce(max(run_date)::text, '') FROM public.note_loads WHERE user_id = ${user}),
      (SELECT md5(coalesce(string_agg(c::text, ',' ORDER BY c.id), ''))
         FROM public.context_corrections c WHERE c.user_id = ${user}),
      (SELECT md5(coalesce(string_agg(r::text, ',' ORDER BY r.id), ''))
         FROM public.context_builder_runs r WHERE r.user_id = ${user}),
      (SELECT md5(coalesce(string_agg(ct::text, ',' ORDER BY ct.id), ''))
         FROM public.contacts ct WHERE ct.user_id = ${user}),
      (SELECT md5(coalesce(string_agg(t::text, ',' ORDER BY t.id), ''))
         FROM public.active_topics t WHERE t.user_id = ${user}),
      (SELECT count(*)::text FROM public.context_builder_indexed_items WHERE user_id = ${user})
    ) AS fp
  `;
  return String(row.fp);
}

function hashOf(value: unknown): string {
  return createHash("sha1").update(JSON.stringify(value)).digest("base64url").slice(0, 16);
}

function seal(history: Map<string, RowHashes>, stores: SnapshotStores): Built {
  const hashes: RowHashes = {};
  const overall = createHash("sha1").update(version);
  for (const [store, rows] of Object.entries(stores)) {
    const map = new Map<string, string>();
    for (const row of rows) {
      const hash = hashOf(row);
      map.set(row.id, hash);
      overall.update(`${store}:${row.id}:${hash};`);
    }
    hashes[store] = map;
  }
  // The version is part of it, so a deploy can never answer 304 to a mirror built by the old code.
  const etag = `${version}-${overall.digest("base64url").slice(0, 20)}`;
  history.delete(etag);
  history.set(etag, hashes);
  while (history.size > HISTORY_SIZE) history.delete(history.keys().next().value!);
  return { etag, stores, hashes };
}

/**
 * The account's assembled snapshot, reused while the fingerprint says nothing it is made of has
 * moved. `user` is the session's account; `assemble` must read only that account's rows.
 */
export async function currentSnapshot(user: TenantId, assemble: (user: TenantId) => Promise<SnapshotStores>): Promise<Built> {
  const cache = cacheOf(user);
  const print = await fingerprint(user, cache);
  const { current } = cache;
  if (current && current.fingerprint === print && Date.now() - current.builtAt < MAX_AGE_MS) {
    return current.built;
  }
  cache.building ??= assemble(user)
    .then((stores) => {
      const built = seal(cache.history, stores);
      cache.current = { fingerprint: print, builtAt: Date.now(), built };
      return built;
    })
    .finally(() => {
      cache.building = null;
    });
  return cache.building;
}

/** The ETags an `If-None-Match` names, unquoted. nginx weakens an ETag (`W/`) when it compresses. */
export function requestedEtags(header: string | null): string[] {
  if (!header) return [];
  return header
    .split(",")
    .map((part) => part.trim().replace(/^W\//, "").replace(/^"|"$/g, ""))
    .filter(Boolean);
}

/**
 * The response body for a client that holds `known`: a delta against the first of those this
 * process still has this account's row hashes for, otherwise the whole snapshot.
 */
export function bodyFor(user: TenantId, built: Built, known: string[]): SnapshotBody {
  const history = cacheOf(user).history;
  const ids = Object.fromEntries(Object.entries(built.stores).map(([store, rows]) => [store, rows.map((row) => row.id)]));
  const base = known.find((etag) => etag !== built.etag && history.has(etag)) ?? null;
  const baseHashes = base ? history.get(base)! : null;

  const stores = baseHashes
    ? Object.fromEntries(
        Object.entries(built.stores).map(([store, rows]) => {
          const before = baseHashes[store];
          const now = built.hashes[store];
          return [store, rows.filter((row) => before?.get(row.id) !== now.get(row.id))];
        }),
      )
    : built.stores;

  return {
    version,
    etag: built.etag,
    mode: baseHashes ? "delta" : "full",
    base,
    // The moment the server confirmed this is current, not when the cached assembly was built.
    generatedAt: new Date().toISOString(),
    stores,
    ids,
  };
}
