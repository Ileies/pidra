// The skills bridge acts for the account a valid signed token names and for nobody else: no token, a
// forged, expired or replayed one, or one naming a malformed account is a 401 on every account route,
// the account-free routes stay open, and a second account neither sees nor changes the first one's
// rows. Fixture: fixtures/bridge.ts.
import { beforeEach, describe, expect, test } from "bun:test";
import { addAccount, useTestDatabase } from "./fixtures/database";
import { BRIDGE_SECRET, calls, loadBridge, resetStubs } from "./fixtures/bridge";
import { requireTenantId } from "../src/db/tenant-id";
import { mintBridgeToken } from "../src/server/bridge-token";

const database = await useTestDatabase();
const mintFor = (path: string, method: string, account: string, at?: number) => mintBridgeToken(BRIDGE_SECRET, account, method, `http://bridge.test${path}`, at);
const { call } = await loadBridge();
const { setPackage } = await import("../src/usage/entitlements");

const SECOND = "22222222-2222-4222-8222-222222222222";
const ID = "00000000-0000-4000-8000-000000000001";
await addAccount(database, SECOND, "second@example.com");

beforeEach(async () => {
  resetStubs();
  await database.sql`truncate notes, questions cascade`;
});

const ACCOUNT_ROUTES: [string, string][] = [
  ["GET", "/api/notes"], ["POST", "/api/notes"], ["PATCH", `/api/notes/${ID}`], ["DELETE", `/api/notes/${ID}`],
  ["POST", `/api/notes/${ID}/restore`], ["GET", `/api/notes/${ID}/history`], ["POST", `/api/notes/revisions/${ID}/revert`],
  ["POST", `/api/questions/${ID}/dismiss`], ["POST", `/api/actions/${ID}/run`],
  ["GET", "/skills"], ["PATCH", "/skills/add_todo_item"], ["POST", `/api/skills/executions/${ID}/confirm`],
  ["POST", "/api/deepen"], ["POST", "/api/chat"], ["POST", "/api/assistant/chat"],
  ["GET", "/api/report-audio/2026-10-05"], ["POST", "/api/report-audio/2026-10-05/0123456789abcdef"],
  ["POST", "/api/context/corrections"], ["POST", `/api/context/corrections/${ID}/revert`],
];

describe("a request proves it comes from the dashboard", () => {
  test("every account route is a 401 without a token or with one signed by another key, even naming a valid account, and nothing ran", async () => {
    for (const secret of [null, "", "wrong", `${BRIDGE_SECRET}x`, BRIDGE_SECRET.slice(1)]) {
      for (const [method, path] of ACCOUNT_ROUTES) {
        const res = await call(path, { method, secret, json: method === "GET" ? undefined : { message: "hi", ids: [ID] } });
        expect([secret, method, path, res.status]).toEqual([secret, method, path, 401]);
        expect(await res.json()).toEqual({ error: "Unauthorized" });
      }
    }
    expect(calls).toEqual([]);
  });

  test("the old static secret and account headers are worth nothing without a token", async () => {
    const headers = { "X-Pidra-Bridge-Secret": BRIDGE_SECRET, "X-Pidra-User": ID };
    const res = await call("/api/notes", { secret: null, headers });
    expect([res.status, await res.json()]).toEqual([401, { error: "Unauthorized" }]);
  });

  test("a token that is expired, from the future, malformed or tampered with is refused, and so is every part of it altered", async () => {
    const now = Date.now();
    const valid = (await call("/api/notes", { token: undefined })).status;
    expect(valid).toBe(200);
    const [, , expText, mac] = (mintFor("/api/notes", "GET", ID, now)).split(".") as [string, string, string, string];
    const tokens: [string, string][] = [
      ["expired", mintFor("/api/notes", "GET", ID, now - 31_000)],
      ["from the future", mintFor("/api/notes", "GET", ID, now + 60_000)],
      ["another account, same signature", `v1.${SECOND}.${expText}.${mac}`],
      ["a later expiry, same signature", `v1.${ID}.${Number(expText) + 1}.${mac}`],
      ["an unknown version", (mintFor("/api/notes", "GET", ID, now)).replace("v1.", "v2.")],
      ["a truncated signature", (mintFor("/api/notes", "GET", ID, now)).slice(0, -4)],
      ["no parts", "garbage"], ["an empty value", ""], ["extra parts", `${mintFor("/api/notes", "GET", ID, now)}.x`],
      ["a non-numeric expiry", `v1.${ID}.soon.${mac}`],
    ];
    for (const [name, token] of tokens) expect([name, (await call("/api/notes", { token })).status]).toEqual([name, 401]);
  });

  test("a token is good for its own method and path only, so a captured one replays nowhere else", async () => {
    const forNotes = mintFor("/api/notes", "GET", ID);
    expect((await call("/api/notes", { token: forNotes })).status).toBe(200);
    expect((await call("/api/notes", { method: "POST", json: { content: "x", scope: "personal" }, token: forNotes })).status).toBe(401);
    expect((await call(`/api/notes/${ID}/history`, { token: forNotes })).status).toBe(401);
    expect((await call("/skills", { token: forNotes })).status).toBe(401);
    // The query string is not part of the binding: it carries parameters, not authority.
    expect((await call("/api/notes?scope=personal", { token: forNotes })).status).toBe(200);
  });

  test("the account is the one in the signed token, never a header or a body", async () => {
    await call("/api/notes", { method: "POST", json: { content: "the owner's note", scope: "personal" } });
    const res = await call("/api/notes", { as: SECOND, headers: { "X-Pidra-User": ID } });
    expect(await res.json()).toEqual([]);
  });

  test("with the secret unset or shorter than 32 characters the bridge refuses everything account-bound", async () => {
    const configured = process.env.PIDRA_BRIDGE_SECRET;
    try {
      for (const value of [undefined, "", "short-secret"]) {
        if (value === undefined) delete process.env.PIDRA_BRIDGE_SECRET; else process.env.PIDRA_BRIDGE_SECRET = value;
        const res = await call("/api/notes", { secret: value ?? "" });
        expect([value, res.status]).toEqual([value, 401]);
        expect(((await res.json()) as { error: string }).error).toContain("PIDRA_BRIDGE_SECRET");
        expect((await call("/api/notes", { secret: value ?? BRIDGE_SECRET })).status).toBe(401);
      }
    } finally {
      process.env.PIDRA_BRIDGE_SECRET = configured;
    }
  });

  test("the right secret is accepted, and the account-free routes never need it", async () => {
    expect((await call("/api/notes")).status).toBe(200);
    for (const path of ["/api/health", "/api/assistant/surfaces"]) expect((await call(path, { secret: null, as: null })).status).toBe(200);
  });
});

describe("a request names its account", () => {
  test("every account route is a 401 when a validly signed token names no usable account, and nothing ran", async () => {
    for (const as of ["", "   ", "owner", "not-a-uuid", "00000000-0000-0000-0000-000000000000", `${SECOND}x`]) {
      for (const [method, path] of ACCOUNT_ROUTES) {
        const res = await call(path, { method, as, json: method === "GET" ? undefined : { message: "hi", ids: [ID] } });
        expect([as, method, path, res.status]).toEqual([as, method, path, 401]);
        expect([as, method, path, await res.json()]).toEqual([as, method, path, { error: "The request names no account" }]);
      }
    }
    expect(calls).toEqual([]);
  });

  test("health, the surface registry and the SMS webhook need no account", async () => {
    expect((await call("/api/health", { as: null })).status).toBe(200);
    expect((await call("/api/assistant/surfaces", { as: null })).status).toBe(200);
    expect((await call("/webhook/sms", { method: "POST", as: null, json: {} })).status).not.toBe(404);
  });
});

describe("two accounts through the bridge", () => {
  const create = async (content: string, as?: string) => {
    const res = await call("/api/notes", { method: "POST", as, json: { content, scope: "personal" } });
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string };
  };

  test("each account lists only its own notes", async () => {
    await create("the owner's note");
    await create("the second account's note", SECOND);
    const text = async (as?: string) => ((await (await call("/api/notes", { as })).json()) as { content: string }[]).map((n) => n.content);
    expect(await text()).toEqual(["the owner's note"]);
    expect(await text(SECOND)).toEqual(["the second account's note"]);
  });

  test("another account's note id is a 404 to edit and delete and has no history", async () => {
    const mine = await create("the owner's note");
    expect((await call(`/api/notes/${mine.id}`, { method: "PATCH", as: SECOND, json: { content: "hijacked" } })).status).toBe(404);
    expect((await call(`/api/notes/${mine.id}`, { method: "DELETE", as: SECOND })).status).toBe(404);
    expect(await (await call(`/api/notes/${mine.id}/history`, { as: SECOND })).json()).toEqual([]);
    expect((await database.sql`select content from notes where id = ${mine.id}`)[0]!.content).toBe("the owner's note");
  });

  test("starter questions are seeded for the named account only, once, and never over one it already has", async () => {
    const seed = async (as?: string) => (await (await call("/api/onboarding/starter-questions", { method: "POST", as })).json()) as { added: number; total: number };
    const rows = async () => (await database.sql`select user_id, kind, status from questions order by question`) as { user_id: string; kind: string; status: string }[];

    expect(await seed(SECOND)).toEqual({ added: 4, total: 4 });
    expect(await seed(SECOND)).toEqual({ added: 0, total: 4 });
    expect((await rows()).every((q) => q.user_id === SECOND && q.kind === "context" && q.status === "open")).toBe(true);

    // A dismissed starter question is not asked again, and the owner still gets a full set of its own.
    await database.sql`update questions set status = 'dismissed' where question like 'Which city%'`;
    expect(await seed(SECOND)).toEqual({ added: 0, total: 4 });
    expect(await seed()).toEqual({ added: 4, total: 4 });
    expect(await database.sql`select 1 from question_events where event = 'asked'`).toHaveLength(8);
  });

  test("model turns and audio act for the named account", async () => {
    await setPackage(requireTenantId(SECOND), "pro"); // The package that includes audio.
    await call("/api/chat", { method: "POST", as: SECOND, json: { message: "hello" } });
    await call("/api/deepen", { method: "POST", as: SECOND, json: { ids: [ID] } });
    await call("/api/report-audio/2026-10-05", { as: SECOND });
    const first = Object.fromEntries(calls.map(([name, args]) => [name, args[0]]));
    expect(first).toEqual({ sendMessage: SECOND, deepen: SECOND, audioManifest: SECOND });
  });
});
