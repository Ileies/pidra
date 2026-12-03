// Device-only, account-scoped mirror foundation. No legacy database, auth cookie, or network access.
import type { Keyed } from "#lib/mirror/types.js";
import { requireTenantId, type TenantId } from "$pipeline/db/tenant-id";
import type { MirrorStore } from "./db.js";

const ACTIVE = "active";
const DATABASE_NAME = "pidra-account-mirror";
type Bucket = "profile" | "mirror" | "pending";
const BUCKETS: Bucket[] = ["profile", "mirror", "pending"];

export interface ActiveProfile {
  readonly user: TenantId;
  readonly epoch: string;
}

interface StoredProfile extends ActiveProfile {
  expiresAt: number;
}

type ProfileSlot = StoredProfile | { user: null; epoch: string; expiresAt: 0 };

export type BindingFence = string | null;

interface CachedValues<T extends Keyed = Keyed> {
  store: string;
  rows: T[];
}

type QueuedWrite = Keyed & { seq: number };
export type LocalWriteStatus = "queued" | "failed";

interface ParkedIntent<T extends QueuedWrite = QueuedWrite> {
  owner: TenantId;
  intent: T;
  status: LocalWriteStatus;
}

export class OfflineProfileStore {
  #database: Promise<IDBDatabase> | null = null;

  constructor(private readonly factory = globalThis.indexedDB) {}

  #open(): Promise<IDBDatabase> {
    this.#database ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = this.factory.open(DATABASE_NAME, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("profile");
        request.result.createObjectStore("mirror", { keyPath: "store" });
        request.result.createObjectStore("pending").createIndex("owner", "owner");
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); this.#database = null; };
        resolve(db);
      };
      request.onerror = () => { this.#database = null; reject(request.error); };
    });
    return this.#database;
  }

  async #withActive<R>(
    fn: (active: ProfileSlot | undefined, stores: Record<Bucket, IDBObjectStore>, done: (value: R) => void) => void,
  ): Promise<R> {
    const db = await this.#open();
    return new Promise((resolve, reject) => {
      // The guard, reads/writes and a possible wipe share one transaction across tabs and worker.
      const tx = db.transaction(BUCKETS, "readwrite");
      const stores = Object.fromEntries(BUCKETS.map((bucket) => [bucket, tx.objectStore(bucket)])) as Record<Bucket, IDBObjectStore>;
      let value: R;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("Offline profile operation aborted"));
      tx.oncomplete = () => resolve(value);
      const read = stores.profile.get(ACTIVE);
      read.onsuccess = () => {
        try {
          fn(read.result as ProfileSlot | undefined, stores, (result) => { value = result; });
        } catch { tx.abort(); }
      };
    });
  }

  /** Restarting the device offline can reopen only the last still-valid active profile. */
  resume(now = Date.now()): Promise<ActiveProfile | null> {
    return this.#withActive((state, stores, done) => {
      if (!state?.user || !this.#allow(state, { user: state.user, epoch: state.epoch }, stores, now)) return done(null);
      done({ user: state.user, epoch: state.epoch });
    });
  }

  /** Snapshot the prior lease and its fence together before requesting session verification. */
  captureLease(now = Date.now()): Promise<{ prior: ActiveProfile | null; fence: BindingFence }> {
    return this.#withActive((state, stores, done) => {
      if (!state?.user) return done({ prior:null, fence:state?.epoch ?? null });
      if (state.expiresAt <= now) return done({ prior:null, fence:this.#clearCurrent(stores) });
      return done({ prior:{ user:state.user, epoch:state.epoch }, fence:state.epoch });
    });
  }

  /** Capture before contacting the auth server. A response begun before a later switch cannot bind. */
  captureBinding(): Promise<BindingFence> {
    return this.#withActive((state, _, done) => done(state?.epoch ?? null));
  }

  /**
   * Only a server-verified response may provide user and absolute expiry, not a localStorage value.
   * For same-account session refresh keep the active epoch; different accounts always clear the mirror.
   */
  bind(fence: BindingFence, verified: { user: TenantId; expiresAt: number }, now = Date.now()): Promise<ActiveProfile | null> {
    const user = requireTenantId(verified.user);
    if (!Number.isSafeInteger(verified.expiresAt) || verified.expiresAt <= now) return Promise.resolve(null);
    return this.#withActive((prior, stores, done) => {
      if ((prior?.epoch ?? null) !== fence) return done(null);
      const canReuse = prior?.user === user && prior.expiresAt > now;
      if (!canReuse) stores.mirror.clear();
      const epoch = canReuse ? prior.epoch : crypto.randomUUID();
      stores.profile.put({ user, epoch, expiresAt: verified.expiresAt }, ACTIVE);
      done({ user, epoch });
    });
  }

  #allow(
    active: ProfileSlot | undefined, wanted: ActiveProfile, stores: Record<Bucket, IDBObjectStore>, now: number,
  ): boolean {
    if (!active || active.user !== wanted.user || active.epoch !== wanted.epoch) return false;
    if (active.expiresAt > now) return true;
    this.#clearCurrent(stores);
    return false;
  }

  #clearCurrent(stores: Record<Bucket, IDBObjectStore>) {
    stores.mirror.clear();
    // Never reset the fence to the initial null; an old unaffiliated bind could otherwise
    // "win" after a different profile signs in and out entirely while its request is pending.
    const epoch = crypto.randomUUID();
    stores.profile.put({ user: null, epoch, expiresAt: 0 } satisfies ProfileSlot, ACTIVE);
    return epoch;
  }

  /** Only clears the profile that actually logged out or received a verified rejection. */
  unbind(wanted: ActiveProfile): Promise<boolean> {
    return this.#withActive((active, stores, done) => {
      if (active?.user !== wanted.user || active.epoch !== wanted.epoch) return done(false);
      this.#clearCurrent(stores);
      // Parked drafts are never transferred to the next active account.
      done(true);
    });
  }

  readRows<T extends Keyed>(wanted: ActiveProfile, store: MirrorStore, now = Date.now()): Promise<T[]> {
    return this.#withActive((active, stores, done) => {
      if (!this.#allow(active, wanted, stores, now)) return done([]);
      const read = stores.mirror.get(store);
      read.onsuccess = () => done((read.result as CachedValues<T> | undefined)?.rows ?? []);
    });
  }

  /** Apply a full mirror only if the network response still belongs to this epoch and account. */
  replaceRows(
    wanted: ActiveProfile, responseUser: TenantId, rows: Partial<Record<MirrorStore, Keyed[]>>, now = Date.now(),
  ): Promise<boolean> {
    if (responseUser !== wanted.user) return Promise.resolve(false);
    return this.#withActive((active, stores, done) => {
      if (!this.#allow(active, wanted, stores, now)) return done(false);
      stores.mirror.clear();
      for (const [store, values] of Object.entries(rows)) {
        if (values) stores.mirror.put({ store, rows: values });
      }
      done(true);
    });
  }

  /** Expires at the server-confirmed time, even when the app never receives a server rejection. */
  expiresAt(wanted: ActiveProfile, now = Date.now()): Promise<number | null> {
    return this.#withActive((active, stores, done) => {
      done(active?.user && this.#allow(active, wanted, stores, now) ? active.expiresAt : null);
    });
  }

  /** An empty report list is still a completed pull; missing marker means there is no snapshot. */
  snapshotReady(wanted: ActiveProfile, now = Date.now()): Promise<boolean> {
    return this.#withActive((active, stores, done) => {
      if (!this.#allow(active, wanted, stores, now)) return done(false);
      const marker = stores.mirror.getKey("reports");
      marker.onsuccess = () => done(marker.result !== undefined);
    });
  }

  /** Allocate order in the same IndexedDB transaction, also when edits land from two tabs. */
  append(wanted: ActiveProfile, intent: QueuedWrite, now = Date.now()): Promise<boolean> {
    return this.#withActive((active, stores, done) => {
      if (!this.#allow(active, wanted, stores, now)) return done(false);
      const requests = stores.pending.index("owner").getAll(wanted.user);
      requests.onsuccess = () => {
        const previous = requests.result as ParkedIntent[];
        const seq = previous.reduce((value, row) => Math.max(value, row.intent.seq + 1), now);
        stores.pending.put({ owner: wanted.user, intent: { ...intent, seq }, status: "queued" }, [wanted.user, intent.id]);
        done(true);
      };
    });
  }

  queue(wanted: ActiveProfile, intent: QueuedWrite, now = Date.now(), status: LocalWriteStatus = "queued"): Promise<boolean> {
    return this.#withActive((active, stores, done) => {
      if (!this.#allow(active, wanted, stores, now)) return done(false);
      stores.pending.put({ owner: wanted.user, intent, status } satisfies ParkedIntent, [wanted.user, intent.id]);
      done(true);
    });
  }

  pending<T extends QueuedWrite>(wanted: ActiveProfile, now = Date.now(), status: LocalWriteStatus = "queued"): Promise<T[]> {
    return this.#withActive((active, stores, done) => {
      if (!this.#allow(active, wanted, stores, now)) return done([]);
      const read = stores.pending.index("owner").getAll(wanted.user);
      read.onsuccess = () => done((read.result as ParkedIntent<T>[]).filter((entry) => entry.status === status)
        .map(({ intent }) => intent).sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id)));
    });
  }

  /** Applies a reply only to the same queued sequence, never resurrecting a replaced or sent draft. */
  settle(
    wanted: ActiveProfile, expected: QueuedWrite, outcome: "sent" | "failed", now = Date.now(),
  ): Promise<boolean> {
    return this.#withActive((active, stores, done) => {
      if (!this.#allow(active, wanted, stores, now)) return done(false);
      const key = [wanted.user, expected.id];
      const read = stores.pending.get(key);
      read.onsuccess = () => {
        const previous = read.result as ParkedIntent | undefined;
        if (!previous || previous.status !== "queued" || previous.intent.seq !== expected.seq) return done(false);
        if (outcome === "sent") stores.pending.delete(key);
        else stores.pending.put({ ...previous, status: "failed" } satisfies ParkedIntent, key);
        done(true);
      };
    });
  }
}
