// Device-only profile state, tested with two independent tabs on the same IndexedDB instance.
import { beforeEach, expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { OfflineProfileStore, type ActiveProfile } from "../src/lib/offline/profile-db";
import { acceptProfileSnapshot, profileMatchesVerifiedUser, profileRequestHeaders, refreshVerifiedProfile } from "../src/lib/offline/profile-transport";
import { requireTenantId, type TenantId } from "../../src/db/tenant-id";

const owner = requireTenantId("c0381664-fe29-445d-90a0-0bcbd4339b02");
const guest = requireTenantId("a0381664-fe29-445d-90a0-0bcbd4339b03");
const now = 1_800_000_000_000;
const day = "2030-01-02";
const rpt = (text: string) => ({ id: day, text });
const draft = (text: string, seq: number, id = "shared-id") => ({ id, seq, text });
let first: OfflineProfileStore;
let second: OfflineProfileStore;

beforeEach(() => {
  const local = new IDBFactory();
  first = new OfflineProfileStore(local);
  second = new OfflineProfileStore(local);
});

async function bind(tab: OfflineProfileStore, user: TenantId, expiry = now + 60_000): Promise<ActiveProfile> {
  const profile = await tab.bind(await tab.captureBinding(), { user, expiresAt: expiry }, now);
  if (!profile) throw new Error("Could not bind a synthetic user");
  return profile;
}

test("reopening offline reads the active account until its locally known expiry", async () => {
  const a = await bind(first, owner, now + 100);
  await first.replaceRows(a, owner, { reports: [rpt("owner")] }, now);
  await first.queue(a, draft("draft not sent", 1), now);
  expect(await second.resume(now + 50)).toEqual(a);
  expect(await second.readRows(a, "reports", now + 50)).toEqual([rpt("owner")]);
  expect(await second.resume(now + 100)).toBeNull();
  expect(await first.readRows(a, "reports", now)).toEqual([]);
  const again = await bind(first, owner);
  expect(await first.readRows(again, "reports", now)).toEqual([]);
  expect(await first.pending(again, now)).toEqual([draft("draft not sent", 1)]);
});

test("account change clears mirror, parks each account's own writes, and rejects late responses", async () => {
  const a = await bind(first, owner);
  await first.replaceRows(a, owner, { reports: [rpt("owner")] }, now);
  await first.queue(a, draft("owner unchanged", 1), now);
  await first.queue(a, draft("failed owner", 2, "failed"), now, "failed");
  const staleFence = await first.captureBinding();

  const b = await bind(second, guest);
  expect(await second.readRows(b, "reports", now)).toEqual([]);
  expect(await first.readRows(a, "reports", now)).toEqual([]);
  expect(await second.pending(b, now)).toEqual([]);
  expect(await second.pending(b, now, "failed")).toEqual([]);
  expect(await first.bind(staleFence, { user: owner, expiresAt: now + 60_000 }, now)).toBeNull();
  expect(await first.replaceRows(a, owner, { reports: [rpt("late owner")] }, now)).toBe(false);
  expect(await second.replaceRows(b, owner, { reports: [rpt("wrong account")] }, now)).toBe(false);
  expect(await first.unbind(a)).toBe(false);
  expect(await second.queue(b, draft("guest same id", 1), now)).toBe(true);
  expect(await second.replaceRows(b, guest, { reports: [rpt("guest")] }, now)).toBe(true);
  expect(await first.settle(a, draft("owner unchanged", 1), "sent", now)).toBe(false);
  expect(await second.pending(b, now)).toEqual([draft("guest same id", 1)]);

  const again = await bind(second, owner);
  expect(await second.readRows(again, "reports", now)).toEqual([]);
  expect(await second.pending(again, now)).toEqual([draft("owner unchanged", 1)]);
  expect(await second.pending(again, now, "failed")).toEqual([draft("failed owner", 2, "failed")]);
  expect(await second.unbind(again)).toBe(true);
  expect(await first.resume(now)).toBeNull();
  expect(await first.pending(a, now)).toEqual([]);
});

test("queued writes remain in sequence after re-opening; account tag alone is not permission", async () => {
  const a = await bind(first, owner);
  await first.queue(a, draft("first", 1, "zz"), now);
  await first.queue(a, draft("second", 2, "aa"), now);
  expect(await second.pending(a, now)).toEqual([draft("first", 1, "zz"), draft("second", 2, "aa")]);
  const headers = profileRequestHeaders(a);
  expect(profileMatchesVerifiedUser(headers, owner)).toBe(true);
  expect(profileMatchesVerifiedUser(headers, guest)).toBe(false);
  expect(profileMatchesVerifiedUser(headers, null)).toBe(false);
  expect(profileMatchesVerifiedUser(new Headers(), owner)).toBe(false);
});

test("the initial anonymous fence cannot bind after an intervening login and logout", async () => {
  const anonymous = await first.captureBinding();
  expect(anonymous).toBeNull();
  const b = await bind(second, guest);
  expect(await second.unbind(b)).toBe(true);
  expect(await first.bind(anonymous, { user: owner, expiresAt: now + 60_000 }, now)).toBeNull();
  expect(await first.resume(now)).toBeNull();
});

test("snapshot application ignores foreign or mismatched HTTP responses and recognized expiry clears the current copy", async () => {
  const localNow = Date.now();
  const a = await first.bind(await first.captureBinding(), { user: owner, expiresAt: localNow + 60_000 });
  if (!a) throw new Error("Missing test profile");
  const owned = (user: TenantId, text: string) => Response.json({ reports: [rpt(text)] },
    { headers: { "x-pidra": "1", "x-pidra-offline-profile": user } });
  expect(await acceptProfileSnapshot(first, a, owned(guest, "foreign"))).toBe(false);
  expect(await acceptProfileSnapshot(first, a, owned(owner, "private"))).toBe(true);
  expect(await acceptProfileSnapshot(first, a, new Response(null, { status: 401 }))).toBe(false);
  expect(await first.readRows(a, "reports")).toEqual([rpt("private")]);
  await first.queue(a, draft("unflushed", 1));
  expect(await acceptProfileSnapshot(first, a, new Response(null, { status: 401, headers: { "x-pidra": "1" } }))).toBe(false);
  expect(await first.resume()).toBeNull();
  const verified = await first.bind(await first.captureBinding(), { user: owner, expiresAt: localNow + 60_000 });
  if (!verified) throw new Error("Missing rebound test profile");
  expect(await first.pending(verified)).toEqual([draft("unflushed", 1)]);
  expect(await first.readRows(verified, "reports")).toEqual([]);
});

test("an account switch during replay parks the edit rather than replaying into the new session", async () => {
  const { drainActiveProfile } = await import("../src/lib/offline/profile-outbox");
  const latest = Date.now();
  const a = await first.bind(await first.captureBinding(), { user: owner, expiresAt: latest + 60_000 });
  if (!a) throw new Error("Missing test profile");
  const intent: import("../src/lib/offline/intents").Intent = {
    id: "fixture-intent", seq: 1, kind: "note.create", payload: { id: "fixture-note", content:"old owner", scope:"personal", expiresAt:null },
    createdAt: new Date(latest).toISOString(), attempts: 0, lastError: null,
  };
  await first.queue(a, intent);
  const started = Promise.withResolvers<void>();
  const replied = Promise.withResolvers<Response>();
  const draining = drainActiveProfile(first, a, async (_, headers) => {
    expect(profileMatchesVerifiedUser(headers, owner)).toBe(true);
    started.resolve();
    return replied.promise;
  });
  await started.promise;
  const b = await second.bind(await second.captureBinding(), { user: guest, expiresAt: latest + 60_000 });
  if (!b) throw new Error("Missing guest test profile");
  replied.resolve(new Response(null, { status: 409, headers: { "x-pidra": "1" } }));
  expect(await draining).toEqual({count:0,complete:false});
  expect(await second.pending(b)).toEqual([]);
  expect(await drainActiveProfile(first, a, async () => { throw new Error("stale profile sent"); })).toEqual({count:0,complete:false});
  const again = await first.bind(await first.captureBinding(), { user: owner, expiresAt: latest + 60_000 });
  if (!again) throw new Error("Missing rebound profile");
  expect(await first.pending(again)).toEqual([intent]);
  expect(await drainActiveProfile(first, again, async (write, headers) => {
    expect(write).toEqual(intent);
    expect(profileMatchesVerifiedUser(headers, owner)).toBe(true);
    return new Response(null, { status: 204, headers: { "x-pidra":"1","x-pidra-offline-profile":owner } });
  })).toEqual({count:1,complete:true});
  expect(await first.pending(again)).toEqual([]);
});

test("a server-confirmed lease refresh preserves offline state through outage and rejects an old login response", async () => {
  const headers = { "x-pidra":"1" };
  const entry = (user: TenantId) => Response.json({user,expiresAt:Date.now()+60_000},{headers});
  const a = await refreshVerifiedProfile(first, async () => entry(owner));
  if (!a) throw new Error("Missing synthetic owner lease");
  await first.replaceRows(a,owner,{reports:[rpt("known cached report")]});
  expect(await refreshVerifiedProfile(first, async () => new Response(null,{status:503,headers}))).toEqual(a);
  expect(await first.readRows(a,"reports")).toEqual([rpt("known cached report")]);
  const underway = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<Response>();
  const old = refreshVerifiedProfile(first,async () => { underway.resolve(); return delayed.promise; });
  await underway.promise;
  const networkErr = Promise.withResolvers<Response>();
  const networkSent = Promise.withResolvers<void>();
  const noResponse = refreshVerifiedProfile(first,async () => { networkSent.resolve(); return networkErr.promise; });
  await networkSent.promise;
  const b = await refreshVerifiedProfile(second,async () => entry(guest));
  expect(b?.user).toBe(guest);
  delayed.resolve(entry(owner));
  expect(await old).toBeNull();
  networkErr.reject(new Error("synthetic transport loss"));
  expect(await noResponse).toBeNull();
  expect(await first.resume()).toEqual(b);
  expect(await first.readRows(a,"reports")).toEqual([]);
});

test("two tabs restoring the same account at once both adopt one lease", async () => {
  const entry = () => Response.json({ user: owner, expiresAt: Date.now() + 60_000 }, { headers: { "x-pidra": "1" } });
  const winner = Promise.withResolvers<Response>();
  const late = Promise.withResolvers<Response>();
  const sent = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const a = refreshVerifiedProfile(first, () => { sent[0].resolve(); return winner.promise; });
  const b = refreshVerifiedProfile(second, () => { sent[1].resolve(); return late.promise; });
  await Promise.all(sent.map((s) => s.promise));
  winner.resolve(entry());
  const lease = await a;
  late.resolve(entry());
  expect(lease).not.toBeNull();
  expect(await b).toEqual(lease);
});

test("snapshot readiness is distinct from empty results and resets on the next account", async () => {
  const a = await bind(first, owner);
  expect(await first.snapshotReady(a, now)).toBe(false);
  expect(await first.expiresAt(a, now)).toBe(now + 60_000);
  await first.replaceRows(a, owner, { reports: [] }, now);
  expect(await second.snapshotReady(a, now)).toBe(true);
  const b = await bind(second, guest, now + 100);
  expect(await second.snapshotReady(b, now)).toBe(false);
  expect(await first.expiresAt(a, now)).toBeNull();
  expect(await second.expiresAt(b, now + 100)).toBeNull();
});

test("two tabs allocate durable queue order per account without accepting a stale view", async () => {
  const a = await bind(first, owner);
  expect(await first.append(a, draft("first", -1, "first"), now)).toBe(true);
  expect(await second.append(a, draft("second", -1, "second"), now)).toBe(true);
  const b = await bind(second, guest);
  expect(await first.append(a, draft("wrong user", -1, "third"), now)).toBe(false);
  expect(await second.pending(b, now)).toEqual([]);
  const again = await bind(first, owner);
  expect(await first.pending(again, now)).toEqual([draft("first", now, "first"), draft("second", now + 1, "second")]);
});
