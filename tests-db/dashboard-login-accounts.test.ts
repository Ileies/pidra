// Login with more than one account: the passkey names the account (no allowCredentials, no owner
// default), the PIN step checks that account's PIN, and a revoked or suspended account gets nothing.
// Only the WebAuthn signature check is stubbed. The single-owner flow itself: dashboard-login-routes.test.ts.
import { beforeEach, expect, mock, spyOn, test } from "bun:test";
import { makeEvent, setPrivateEnv } from "./fixtures/dashboard";
import { addAccount, BRIDGE_OWNER_ID, useTestDatabase } from "./fixtures/database";
import { requireTenantId } from "../src/db/tenant-id";

const verifyCalls: any[] = [];
const webauthnPath = Bun.resolveSync("@simplewebauthn/server", `${import.meta.dir}/../dashboard`);
const real = await import(webauthnPath);
mock.module(webauthnPath, () => ({
  ...real,
  verifyAuthenticationResponse: async (args: any) => { verifyCalls.push(args); return { verified: true, authenticationInfo: { newCounter: 9 } }; },
}));

const database = await useTestDatabase();
const owner = requireTenantId(BRIDGE_OWNER_ID);
setPrivateEnv();
const auth = await import("../dashboard/src/lib/server/auth");
const webauthnVerify = (await import("../dashboard/src/routes/api/auth/webauthn/verify/+server")).POST;
const pinVerify = (await import("../dashboard/src/routes/api/auth/pin/verify/+server")).POST;
spyOn(Bun.password, "hash").mockImplementation(async (pin: any) => `argon2id-stub:${pin}`);
spyOn(Bun.password, "verify").mockImplementation(async (pin: any, hash: any) => hash === `argon2id-stub:${pin}`);

let ipCounter = 0;
const freshIp = () => `198.51.100.${++ipCounter}`;
const sessionCount = async () => (await database.sql`select count(*)::int as n from auth_sessions`)[0]!.n as number;
const assertion = (id: string) => ({ id, rawId: id, type: "public-key", response: {} });
const challenge = () => { auth.storeChallenge("nonce-1", "the-challenge"); return "nonce-1"; };
const credential = (user: string, credentialId: string) =>
  auth.addCredential(requireTenantId(user), { credentialId, rpId: "example.test", publicKey: "cHVibGlj", counter: 3 });
const second = async (email: string) => {
  const id = requireTenantId(crypto.randomUUID());
  await addAccount(database, id, email);
  return id;
};

beforeEach(async () => {
  verifyCalls.length = 0;
  await database.sql`truncate auth_sessions, auth_credentials, auth_pin cascade`;
});

test("a second account signs in with its own passkey and PIN, and gets a session of its own", async () => {
  const user = await second("second@example.test");
  await credential(user, "cred-second");
  await auth.setPin(user, "123456");
  await auth.setPin(owner, "654321");
  await credential(owner, "cred-a");

  const ip = freshIp();
  const passkey = makeEvent({ json: { nonce: challenge(), response: assertion("cred-second") }, ip });
  expect((await webauthnVerify(passkey)).status).toBe(200);
  expect(verifyCalls).toHaveLength(1);
  expect(verifyCalls[0].credential).toMatchObject({ id: "cred-second" });
  const step = passkey.cookies.sets[0]!.value;
  expect(auth.checkPkv(step)).toEqual({ credentialId: "cred-second", user, attempts: 0 });

  // The owner's PIN does not open the second account's step; the second account's own PIN does.
  const wrong = await pinVerify(makeEvent({ json: { pin: "654321" }, cookies: { [auth.PKV_COOKIE]: step }, ip }));
  expect(wrong.status).toBe(401);
  const event = makeEvent({ json: { pin: "123456" }, cookies: { [auth.PKV_COOKIE]: step }, ip });
  expect((await pinVerify(event)).status).toBe(200);
  const session = event.cookies.sets.find((c) => c.name === auth.SESSION_COOKIE)!;
  expect(await auth.validateSession(session.value)).toMatchObject({ user });
  expect(await sessionCount()).toBe(1);
  expect(await auth.listSessions(owner)).toEqual([]);
});

test("a passkey the account no longer holds is refused at the PIN step, and mints no session", async () => {
  await credential(owner, "cred-a");
  await auth.setPin(owner, "123456");
  const step = auth.issuePkv("cred-a", owner);
  await database.sql`delete from auth_credentials where credential_id = 'cred-a'`;
  const pin = await pinVerify(makeEvent({ json: { pin: "123456" }, cookies: { [auth.PKV_COOKIE]: step }, ip: freshIp() }));
  expect(pin.status).toBe(401);
  expect(await sessionCount()).toBe(0);
});

test("a suspended account's passkey is not recognised, and an unknown one counts against the address", async () => {
  const user = await second("suspended@example.test");
  await credential(user, "cred-suspended");
  await database.sql`update users set status = 'suspended' where id = ${user}`;
  const ip = freshIp();
  for (const id of ["cred-suspended", "cred-unknown"]) {
    expect((await webauthnVerify(makeEvent({ json: { nonce: challenge(), response: assertion(id) }, ip }))).status).toBe(401);
  }
  expect(verifyCalls).toHaveLength(0);
  for (let i = 0; i < 8; i++) auth.recordIpFailure(ip);
  expect(auth.ipLocked(ip)).toBe(true);
});
