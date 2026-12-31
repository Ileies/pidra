// The public homepage's launch list: `/home` sign-up and removal, and the operator's card on `/admin`.
// Real SQL through the app role; visitors carry no session and no user scope.
import { beforeEach, describe, expect, test } from "bun:test";
import { makeEvent, setPrivateEnv } from "./fixtures/dashboard";
import { BRIDGE_OWNER_ID, useTestDatabase } from "./fixtures/database";

const database = await useTestDatabase();
setPrivateEnv();
const sql = database.sql;
const home = await import("../dashboard/src/routes/home/+page.server");
const admin = await import("../dashboard/src/routes/admin/+page.server");

let visitors = 0;
/** A new address per call unless given: the limits are kept in memory for the whole file. */
const post = (fields: Record<string, string>, ip = `198.51.100.${++visitors}`) => makeEvent({ body: new URLSearchParams(fields), ip }) as any;
/** What an action did: the redirect it threw, or the failure it returned. */
async function outcome(result: unknown): Promise<unknown> {
  try {
    const failed = (await result) as any;
    return { status: failed.status, ...failed.data };
  } catch (thrown: any) {
    if (!thrown?.location) throw thrown;
    return thrown.location;
  }
}
const join = (fields: Record<string, string>, ip?: string) => outcome(home.actions.join!(post(fields, ip)));
const leave = (fields: Record<string, string>, ip?: string) => outcome(home.actions.leave!(post(fields, ip)));
const listed = async () => (await sql`select email from launch_signups order by created_at, email`).map((r: any) => r.email);

beforeEach(async () => { await sql`truncate launch_signups`; });

describe("/home", () => {
  test("an address is stored once, lower-cased, and a repeat answers exactly the same", async () => {
    const first = await join({ email: "  Reader@Example.com " });
    expect(first).toBe("/home?list=joined#notify");
    expect(await join({ email: "reader@example.COM" })).toBe(first as string);
    expect(await listed()).toEqual(["reader@example.com"]);
  });

  test("something that is no address is a 400 that keeps what was typed", async () => {
    for (const email of ["", "reader", "reader@", "@example.com", "a b@example.com", `${"x".repeat(250)}@example.com`]) {
      expect(await join({ email }), email).toMatchObject({ status: 400, form: "join", email: email.trim(), error: expect.any(String) });
    }
    expect(await listed()).toEqual([]);
  });

  test("a filled honeypot gets the normal answer and is not stored", async () => {
    expect(await join({ email: "bot@example.com", company: "Bots Ltd" })).toBe("/home?list=joined#notify");
    expect(await listed()).toEqual([]);
  });

  test("leaving removes the address and never tells whether it was listed", async () => {
    await join({ email: "reader@example.com" });
    await join({ email: "other@example.com" });
    const left = await leave({ email: "READER@example.com" });
    expect(left).toBe("/home?list=left#address");
    expect(await leave({ email: "never@example.com" })).toBe(left as string);
    expect(await listed()).toEqual(["other@example.com"]);
    expect(await leave({ email: "nope" })).toMatchObject({ status: 400, form: "leave" });
  });

  test("one network is stopped after twenty tries, others go on", async () => {
    for (let i = 0; i < 20; i++) expect(await join({ email: `r${i}@example.com` }, "192.0.2.1")).toBe("/home?list=joined#notify");
    expect(await join({ email: "r20@example.com" }, "192.0.2.1")).toMatchObject({ status: 429, form: "join" });
    expect(await leave({ email: "r0@example.com" }, "192.0.2.1")).toMatchObject({ status: 429, form: "leave" });
    expect(await join({ email: "r20@example.com" }, "192.0.2.2")).toBe("/home?list=joined#notify");
    expect(await listed()).toHaveLength(21);
  });

  test("a client that keeps trying after its limit does not shut the form for everyone else", async () => {
    let refused = 0;
    for (let i = 0; i < 2_100; i++) if (typeof (await join({ email: "same@example.com" }, "192.0.2.3")) !== "string") refused++;
    expect(refused).toBe(2_080);
    expect(await join({ email: "reader@example.com" })).toBe("/home?list=joined#notify");
  });

  test("a database that refuses is reported as not saved, never as success", async () => {
    await sql`alter table launch_signups rename to launch_signups_away`;
    try {
      expect(await join({ email: "reader@example.com" })).toMatchObject({ status: 503, form: "join", email: "reader@example.com" });
    } finally {
      await sql`alter table launch_signups_away rename to launch_signups`;
    }
  });

  test("a signed-in reader is sent to the app, a visitor gets the page without touching the database", async () => {
    const load = (session: { id: string } | null, path = "/home") => home.load(makeEvent({ method: "GET", path, session }) as any) as any;
    expect(() => load({ id: "s" })).toThrow(expect.objectContaining({ status: 303, location: "/" }));
    expect(load(null)).toMatchObject({ origin: "https://example.test", list: null });
    expect(load(null, "/home?list=joined").list).toBe("joined");
    expect(load(null, "/home?list=<b>").list).toBeNull();
  });

  test("the table itself refuses an address that is not lower-case", async () => {
    await expect(sql`insert into launch_signups (email) values ('Reader@example.com')`.execute()).rejects.toThrow(/launch_signups_email_check/);
  });
});

describe("the launch list on /admin", () => {
  const asAdmin = (fields: Record<string, string> = {}) => makeEvent({ body: new URLSearchParams(fields), session: { id: "s", user: BRIDGE_OWNER_ID } }) as any;

  test("clearing deletes what the page showed and keeps an address that came in since", async () => {
    await join({ email: "first@example.com" });
    await join({ email: "second@example.com" });
    const { launch } = (await admin.load(asAdmin())) as any;
    expect(launch.emails).toEqual(["first@example.com", "second@example.com"]);
    await join({ email: "late@example.com" });
    expect(await admin.actions.clearLaunch!(asAdmin({ until: launch.until }))).toEqual({ message: "2 addresses deleted." });
    expect(await listed()).toEqual(["late@example.com"]);
  });

  test("a missing or malformed time deletes nothing", async () => {
    await join({ email: "first@example.com" });
    for (const until of ["", "soon"]) expect(await admin.actions.clearLaunch!(asAdmin({ until }))).toMatchObject({ status: 400 });
    expect(await listed()).toEqual(["first@example.com"]);
  });

  test("an account that is not an operator gets a 404 for the list and for clearing it", async () => {
    await join({ email: "first@example.com" });
    await sql`update users set role = 'user' where id = ${BRIDGE_OWNER_ID}`;
    try {
      await expect(Promise.resolve(admin.load(asAdmin()))).rejects.toMatchObject({ status: 404 });
      await expect(Promise.resolve(admin.actions.clearLaunch!(asAdmin({ until: "2100-01-01" })))).rejects.toMatchObject({ status: 404 });
    } finally {
      await sql`update users set role = 'admin' where id = ${BRIDGE_OWNER_ID}`;
    }
    expect(await listed()).toEqual(["first@example.com"]);
  });
});
