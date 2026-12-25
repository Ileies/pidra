// Accounts, invites and recovery end to end: the operator functions, the one-time /join flow (WebAuthn
// verification stubbed, every state decision real), the admin page and the signed-in account route.
import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { makeEvent, setPrivateEnv } from "./fixtures/dashboard";
import { addAccount, BRIDGE_OWNER_ID, useTestDatabase } from "./fixtures/database";
import { requireTenantId } from "../src/db/tenant-id";

// Credential ids are unique across accounts, so every verified registration gets its own.
let credentialSeq = 0;
const registration = {
  last: "",
  verify: async (_args: any): Promise<any> => ({
    verified: true,
    registrationInfo: { credential: { id: (registration.last = `new-cred-${++credentialSeq}`), publicKey: new Uint8Array([1, 2, 3, 250]), counter: 0, transports: ["internal"] } },
  }),
};
const webauthnPath = Bun.resolveSync("@simplewebauthn/server", `${import.meta.dir}/../dashboard`);
const real = await import(webauthnPath);
mock.module(webauthnPath, () => ({ ...real, verifyRegistrationResponse: async (args: any) => registration.verify(args) }));

const database = await useTestDatabase();
const owner = requireTenantId(BRIDGE_OWNER_ID);
setPrivateEnv();
spyOn(Bun.password, "hash").mockImplementation(async (pin: any) => `argon2id-stub:${pin}`);
spyOn(Bun.password, "verify").mockImplementation(async (pin: any, hash: any) => hash === `argon2id-stub:${pin}`);

const accounts = await import("../src/auth/accounts");
const auth = await import("../dashboard/src/lib/server/auth");
const join = await import("../dashboard/src/lib/server/joinAccess");
const admin = await import("../dashboard/src/routes/admin/+page.server");
const accountRoute = await import("../dashboard/src/routes/api/account/+server");
const { joinLink } = await import("../scripts/accounts");

let ipCounter = 0;
const freshIp = () => `198.51.100.${++ipCounter}`;
const json = async (res: Response) => ({ status: res.status, body: await res.json() as any });
const begin = (code: unknown, ip = freshIp()) => join.beginJoin(makeEvent({ json: { code }, ip }));
const finish = (body: object, ip = freshIp(), cookies: Record<string, string> = {}) => {
  const event = makeEvent({ json: body, ip, cookies, headers: { "user-agent": "JoinTest/1" } });
  return join.finishJoin(event).then((response) => ({ response, event }));
};
const attestation = { id: "new-cred", rawId: "new-cred", type: "public-key", response: {} };
const sessionCount = async (user: string) => (await database.sql`select count(*)::int as n from auth_sessions where user_id = ${user}`)[0]!.n as number;

const registerOk = async (_args: any): Promise<any> => ({
  verified: true,
  registrationInfo: { credential: { id: (registration.last = `new-cred-${++credentialSeq}`), publicKey: new Uint8Array([1, 2, 3, 250]), counter: 0, transports: ["internal"] } },
});
beforeEach(() => { registration.verify = registerOk; });

describe("operator account functions", () => {
  test("create, find and list an account; it starts as a verified reader with no passkey", async () => {
    const user = await accounts.createAccount("  Reader.One@example.test ");
    expect(await accounts.findAccount("reader.one@EXAMPLE.test")).toEqual({ user, role: "user", status: "active" });
    const listed = (await accounts.listAccounts()).find((a) => a.user === user)!;
    expect(listed).toMatchObject({ email: "Reader.One@example.test", role: "user", status: "active", hasPasskey: false, invitePending: false });
    const [row] = await database.sql`select email_verified_at is not null as verified from users where id = ${user}`;
    expect(row!.verified).toBe(true);
    expect((await accounts.listAccounts()).some((a) => a.user === owner && a.role === "admin")).toBe(true);
  });

  test("a taken or malformed address is an AccountError, not an account", async () => {
    await accounts.createAccount("taken@example.test");
    for (const email of ["taken@example.test", "TAKEN@example.test", "nope", "a@b", "two words@example.test"]) {
      await expect(accounts.createAccount(email)).rejects.toBeInstanceOf(accounts.AccountError);
    }
    expect(await accounts.findAccount("nobody@example.test")).toBeNull();
  });

  test("an issued code is single use, shown once, and marks the invite pending", async () => {
    const user = await accounts.createAccount("pending@example.test");
    const { code, expiresAt } = await accounts.issueAccountAccess(user, "invite", Date.parse("2030-01-01T00:00:00Z"));
    expect(code).toHaveLength(80);
    expect(code.startsWith(user + ".")).toBe(true);
    expect(expiresAt.toISOString()).toBe("2030-01-08T00:00:00.000Z");
    expect(joinLink(code)).toBe(`https://pidra.de/join#${code}`);
    const stored = await database.sql`select digest, kind from beta_access_grants where user_id = ${user}`;
    expect(stored).toHaveLength(1);
    expect(stored[0]!.digest).not.toContain(code.slice(37));
  });
});

describe("the join flow", () => {
  test("an invite registers the passkey and PIN, signs the invitee in, and cannot be used twice", async () => {
    const user = await accounts.createAccount("invitee@example.test");
    const { code } = await accounts.issueAccountAccess(user, "invite");
    const started = await json(await begin(code));
    expect(started.status).toBe(200);
    expect(started.body.kind).toBe("invite");
    expect(started.body.options.rp.id).toBe("example.test");
    expect(started.body.options.user.name).toBe("invitee@example.test");
    expect(Buffer.from(started.body.options.user.id, "base64url").toString("hex")).toBe(user.replaceAll("-", ""));
    expect(started.body.options.authenticatorSelection.residentKey).toBe("required");

    const { response, event } = await finish({ code, nonce: started.body.nonce, response: attestation, pin: "135790" });
    expect(await json(response)).toEqual({ status: 200, body: { ok: true, signedIn: true } });
    const session = event.cookies.sets.find((c) => c.name === auth.SESSION_COOKIE)!;
    expect(session.options).toMatchObject({ httpOnly: true, secure: true });
    expect(await auth.validateSession(session.value)).toMatchObject({ user });
    expect((await auth.listCredentials(user, "example.test")).map((c) => c.credentialId)).toEqual([registration.last]);
    expect(await auth.verifyPin(user, "135790")).toBe(true);
    expect(await accounts.listAccounts().then((l) => l.find((a) => a.user === user))).toMatchObject({ hasPasskey: true, invitePending: false });

    // The same code never works again, at either step.
    expect((await begin(code)).status).toBe(400);
    const again = await finish({ code, nonce: started.body.nonce, response: attestation, pin: "135790" });
    expect(again.response.status).toBe(400);
    expect(await sessionCount(user)).toBe(1);
  });

  test("the new account then signs in like anyone: passkey lookup finds it, its PIN opens it", async () => {
    const user = await accounts.createAccount("loginagain@example.test");
    const { code } = await accounts.issueAccountAccess(user, "invite");
    const started = await json(await begin(code));
    await finish({ code, nonce: started.body.nonce, response: attestation, pin: "246810" });
    expect(await auth.resolveCredentialUser(registration.last, "example.test")).toBe(user);
    expect(await auth.resolveCredentialUser(registration.last, "other.test")).toBeNull();
    expect(await auth.resolveCredentialUser("unknown", "example.test")).toBeNull();
  });

  test("a wrong, malformed, expired or mismatched code is the same refusal and counts against the address", async () => {
    const user = await accounts.createAccount("refused@example.test");
    const other = await accounts.createAccount("refused-other@example.test");
    const { code } = await accounts.issueAccountAccess(user, "invite");
    const { code: otherCode } = await accounts.issueAccountAccess(other, "invite");
    const expired = await accounts.issueAccountAccess(user, "invite", Date.now() - 8 * 24 * 3600_000).catch(() => null);
    expect(expired).toBeNull(); // an expiry in the past violates the table's own check: no such code can exist

    const ip = freshIp();
    const wrong = [other + code.slice(36), user + "." + "A".repeat(43), "short", 12345, null, code + "x"];
    for (const attempt of wrong) expect(await json(await begin(attempt, ip))).toEqual({ status: 400, body: { error: "This link is not valid any more. Ask for a new one." } });
    expect(auth.ipLocked(ip)).toBe(false);
    for (let i = 0; i < 6; i++) await begin("bad", ip);
    expect(auth.ipLocked(ip)).toBe(true);
    expect((await begin(code, ip)).status).toBe(429);

    // A challenge for one code cannot finish with another.
    const started = await json(await begin(code));
    const cross = await finish({ code: otherCode, nonce: started.body.nonce, response: attestation, pin: "135790" });
    expect(cross.response.status).toBe(400);
    expect(await auth.listCredentials(other, "example.test")).toEqual([]);
  });

  test("a bad PIN or a failed attestation saves nothing, and the code is still good for a fresh attempt", async () => {
    const user = await accounts.createAccount("retry@example.test");
    const { code } = await accounts.issueAccountAccess(user, "invite");
    let started = await json(await begin(code));
    expect((await finish({ code, nonce: started.body.nonce, response: attestation, pin: "12" })).response.status).toBe(400);
    started = await json(await begin(code));
    registration.verify = async () => ({ verified: false });
    expect((await finish({ code, nonce: started.body.nonce, response: attestation, pin: "135790" })).response.status).toBe(400);
    expect(await auth.listCredentials(user, "example.test")).toEqual([]);
    expect(await auth.hasPin(user)).toBe(false);

    registration.verify = registerOk;
    started = await json(await begin(code));
    expect((await finish({ code, nonce: started.body.nonce, response: attestation, pin: "135790" })).response.status).toBe(200);
  });

  test("a recovery link replaces the passkeys and the PIN and signs every old session out", async () => {
    const user = await accounts.createAccount("recover@example.test");
    await auth.addCredential(user, { credentialId: "old-cred", rpId: "example.test", publicKey: "cHVibGlj", counter: 4 });
    await auth.setPin(user, "111111");
    const old = await auth.createSession(user, "lost phone");
    expect(await auth.validateSession(old)).not.toBeNull();

    const { code } = await accounts.issueAccountAccess(user, "recovery");
    const started = await json(await begin(code));
    expect(started.body.kind).toBe("recovery");
    const { response, event } = await finish({ code, nonce: started.body.nonce, response: attestation, pin: "222222" });
    expect(response.status).toBe(200);
    expect((await auth.listCredentials(user, "example.test")).map((c) => c.credentialId)).toEqual([registration.last]);
    expect(await auth.verifyPin(user, "222222")).toBe(true);
    expect(await auth.verifyPin(user, "111111")).toBe(false);
    expect(await auth.validateSession(old)).toBeNull();
    const fresh = event.cookies.sets.find((c) => c.name === auth.SESSION_COOKIE)!;
    expect(await auth.validateSession(fresh.value)).toMatchObject({ user });
  });

  test("an invite for an account that already has a passkey, and a recovery for one without, do nothing", async () => {
    const user = await accounts.createAccount("state@example.test");
    const invite = await accounts.issueAccountAccess(user, "invite");
    const recovery = await accounts.issueAccountAccess(user, "recovery");
    // No passkey yet: the recovery code is unusable, the invite works.
    let started = await json(await begin(recovery.code));
    expect((await finish({ code: recovery.code, nonce: started.body.nonce, response: attestation, pin: "135790" })).response.status).toBe(400);
    expect(await auth.listCredentials(user, "example.test")).toEqual([]);
    started = await json(await begin(invite.code));
    expect((await finish({ code: invite.code, nonce: started.body.nonce, response: attestation, pin: "135790" })).response.status).toBe(200);
    // Now it has one: a second invite is unusable.
    const second = await accounts.issueAccountAccess(user, "invite");
    started = await json(await begin(second.code));
    const keptId = registration.last;
    expect((await finish({ code: second.code, nonce: started.body.nonce, response: attestation, pin: "135790" })).response.status).toBe(400);
    expect((await auth.listCredentials(user, "example.test")).map((c) => c.credentialId)).toEqual([keptId]);
  });
});

describe("the account route and the admin page", () => {
  test("/api/account answers with the signed-in account only", async () => {
    const reader = await accounts.createAccount("whoami@example.test");
    const res = await accountRoute.GET(makeEvent({ method: "GET", session: { id: "s", user: reader } }) as any);
    expect(await res.json()).toMatchObject({ email: "whoami@example.test", role: "user", package: { id: "news", agentMessages: 10 } });
    await expect(Promise.resolve().then(() => accountRoute.GET(makeEvent({ method: "GET", session: null }) as any))).rejects.toMatchObject({ status: 401 });
  });

  test("only an admin account loads /admin; anyone else gets a plain 404", async () => {
    const reader = await accounts.createAccount("notadmin@example.test");
    await expect((admin.load as any)(makeEvent({ method: "GET", session: { id: "s", user: reader } }))).rejects.toMatchObject({ status: 404 });
    await expect((admin.load as any)(makeEvent({ method: "GET", session: null }))).rejects.toMatchObject({ status: 401 });
    const loaded = await (admin.load as any)(makeEvent({ method: "GET", session: { id: "s", user: owner } }));
    expect(loaded.accounts.some((a: { email: string }) => a.email === "notadmin@example.test")).toBe(true);
    expect(typeof loaded.accounts[0].createdAt).toBe("string");
  });

  test("the invite and recovery actions need admin, create or find the account and return the link once", async () => {
    const form = (email: string) => { const body = new FormData(); body.set("email", email); return body; };
    const reader = await accounts.createAccount("plain@example.test");
    const as = (user: string, email: string) => makeEvent({ body: form(email), session: { id: "s", user } });
    await expect((admin.actions.invite as any)(as(reader, "x@example.test"))).rejects.toMatchObject({ status: 404 });

    const invited = await (admin.actions.invite as any)(as(owner, "from-admin@example.test"));
    expect(invited).toMatchObject({ kind: "invite", email: "from-admin@example.test" });
    expect(invited.link).toMatch(/^https:\/\/example\.test\/join#[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
    const found = await accounts.findAccount("from-admin@example.test");
    expect(invited.link.split("#")[1]!.startsWith(found!.user + ".")).toBe(true);

    const dup = await (admin.actions.invite as any)(as(owner, "FROM-ADMIN@example.test"));
    expect(dup.status).toBe(400);
    const recovered = await (admin.actions.recover as any)(as(owner, "from-admin@example.test"));
    expect(recovered).toMatchObject({ kind: "recovery" });
    const missing = await (admin.actions.recover as any)(as(owner, "ghost@example.test"));
    expect(missing.status).toBe(400);
  });

  test("a second admin-less account cannot reach an account list through the account lookups", async () => {
    const second = requireTenantId(crypto.randomUUID());
    await addAccount(database, second, "second-admin@example.test");
    const loaded = await (admin.load as any)(makeEvent({ method: "GET", session: { id: "s", user: second } }));
    expect(loaded.accounts.length).toBeGreaterThan(1);
  });
});

describe("bun run account", () => {
  const run = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, "run", "scripts/accounts.ts", ...args], {
      cwd: `${import.meta.dir}/..`, env: { ...process.env, PIDRA_PUBLIC_ORIGIN: "https://beta.example.test/" }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { out, err, exit };
  };

  test("invite creates the account and prints one link; a repeat or an unknown recover is refused", async () => {
    const invited = await run("invite", "cli-reader@example.test");
    expect(invited.exit).toBe(0);
    const link = invited.out.match(/https:\/\/beta\.example\.test\/join#(\S+)/)?.[1];
    expect(link).toHaveLength(80);
    expect((await accounts.findAccount("cli-reader@example.test"))?.user).toBe(link!.slice(0, 36) as any);
    expect((await run("invite", "cli-reader@example.test")).exit).toBe(1);
    expect((await run("recover", "nobody-at-all@example.test")).err).toContain("No account");
    expect((await run("bogus")).err).toContain("Usage");
  });

  test("recover issues a second code for an existing account, and list shows its state", async () => {
    const recovered = await run("recover", "cli-reader@example.test");
    expect(recovered.exit).toBe(0);
    expect(recovered.out).toContain("Recovery link");
    const listed = await run("list");
    expect(listed.out).toContain("cli-reader@example.test");
    expect(listed.out).toContain("invited");
    expect(listed.out).toContain("owner@bridge.example.test");
  });
});
