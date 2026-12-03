// Disposable PostgreSQL with exact-session and separate scoped fixture writes.
import { afterAll, expect,test } from "bun:test";
import { SQL } from "bun";
import { createHash, randomBytes } from "node:crypto";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations,runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";
import { createTenantAppRole } from "./fixtures/tenant-app-role";
import { requireTenantId } from "../src/db/tenant-id";

const fixture = await createLegacyDatabase(process.env.PIDRA_TEST_DATABASE_URL ?? "");
afterAll(fixture.close);
const {sql} = fixture;
const migrations = await readMigrations();
const a = requireTenantId(crypto.randomUUID()), b = requireTenantId(crypto.randomUUID());
const owner = {id:a,email:"invite-a@example.test"};
await runMigrations(sql,migrations,{through:1});
await sql`INSERT INTO public.users (id,email,email_verified_at,role) VALUES (${a},${owner.email},now(),'admin')`;
const sessionRoles = await makeFixtureSessionRoles(sql);
await runMigrations(sql,migrations,{through:13,owner,enforce:true,sessionRoles});
await sql`INSERT INTO public.users (id,email,email_verified_at) VALUES (${b},'recovery-b@example.test',now())`;
const role = await createTenantAppRole(fixture,{
  beta_access_grants:["SELECT","INSERT","UPDATE"],auth_credentials:["SELECT","INSERT","DELETE"],
  auth_sessions:["INSERT","DELETE"],
});
await sql.unsafe(`GRANT SELECT (id,status,email_verified_at,deleted_at) ON public.users TO ${role.role}`);
await sql.unsafe(`GRANT ${sessionRoles.execute} TO ${role.role} WITH INHERIT TRUE, SET FALSE`);
const restricted = new SQL(role.url,{max:1});
afterAll(()=>restricted.close());
process.env.DATABASE_URL = role.url;
process.env.PIDRA_TENANT_ACCESS_FIXTURE = "1";
const {issueLocalBetaAccess,probeLocalBetaAccess,completeLocalBetaAccess,createLocalBetaSessionAfterPasskey} =
  await import("../src/auth/tenant-beta-access");

const fake = (credentialId:string) => ({credentialId,rpId:"localhost" as const,publicKey:"synthetic-verifier-output",counter:0});
const digest = (raw:string) => createHash("sha256").update(raw).digest("hex");
const deadline = () => new Date(Date.now()+120_000);
const pendingGrant = (code:string) => sql<{used_at:Date|null}[]>`SELECT used_at FROM beta_access_grants WHERE digest=${digest(code)}`;
const resolved = (raw:string) => restricted<{user_id:string}[]>`SELECT user_id FROM pidra_auth.resolve_session(${digest(raw)})`;

test("closed, expiring invitations bind one synthetic account and are consumed exactly once",async () => {
  const grant = await issueLocalBetaAccess(a,"invite",deadline());
  expect(await probeLocalBetaAccess(grant,"invite")).toBe(a);
  expect(await probeLocalBetaAccess(grant,"recovery")).toBeNull();
  expect(await probeLocalBetaAccess(b+grant.slice(36),"invite")).toBeNull();
  expect(await completeLocalBetaAccess(grant,"invite",b,fake("cross-account"))).toBe(false);
  const expired = a+"."+randomBytes(32).toString("base64url");
  await sql`INSERT INTO beta_access_grants (user_id,digest,kind,created_at,expires_at)
    VALUES (${a},${digest(expired)},'invite',now()-interval '2 hours',now()-interval '1 hour')`;
  expect(await probeLocalBetaAccess(expired,"invite")).toBeNull();
  expect(await completeLocalBetaAccess(expired,"invite",a,fake("expired"))).toBe(false);
  await sql`UPDATE users SET status='suspended' WHERE id=${a}`;
  expect(await probeLocalBetaAccess(grant,"invite")).toBeNull();
  expect(await completeLocalBetaAccess(grant,"invite",a,fake("suspended"))).toBe(false);
  await sql`UPDATE users SET status='active' WHERE id=${a}`;
  expect((await pendingGrant(grant))[0].used_at).toBeNull();

  const duplicate = await issueLocalBetaAccess(a,"invite",deadline());
  const attempts = await Promise.all([
    completeLocalBetaAccess(grant,"invite",a,fake("alpha-original")),
    completeLocalBetaAccess(grant,"invite",a,fake("alpha-original")),
    completeLocalBetaAccess(duplicate,"invite",a,fake("alpha-original")),
  ]);
  expect(attempts.filter(Boolean)).toHaveLength(1);
  expect(await sql<{credential_id:string}[]>`SELECT credential_id FROM auth_credentials WHERE user_id=${a}`)
    .toEqual([{credential_id:"alpha-original"}]);
  expect(await completeLocalBetaAccess(grant,"invite",a,fake("second-invite-key"))).toBe(false);
  expect(await completeLocalBetaAccess(duplicate,"invite",a,fake("second-invite-key"))).toBe(false);
  expect(await sql<{n:number}[]>`SELECT count(*)::int AS n FROM beta_access_grants WHERE user_id=${a}
    AND kind='invite' AND used_at IS NOT NULL`).toEqual([{n:1}]);
  expect(await sql<{n:number}[]>`SELECT count(*)::int AS n FROM auth_sessions`).toEqual([{n:0}]);
  await sql`DELETE FROM auth_credentials WHERE user_id=${a}`;
});

test("recovery retires only that account after verified replacement; invalid/failed attempts preserve old access",async () => {
  const aInvite = await issueLocalBetaAccess(a,"invite",deadline());
  const bInvite = await issueLocalBetaAccess(b,"invite",deadline());
  expect(await completeLocalBetaAccess(aInvite,"invite",a,fake("alpha-original"))).toBe(true);
  expect(await completeLocalBetaAccess(bInvite,"invite",b,fake("beta-original"))).toBe(true);
  const aBefore = await createLocalBetaSessionAfterPasskey(a,"alpha-original",null,deadline());
  const bBefore = await createLocalBetaSessionAfterPasskey(b,"beta-original",null,deadline());
  if (!aBefore || !bBefore) throw new Error("Could not mint fixture sessions");
  const code = await issueLocalBetaAccess(a,"recovery",deadline());
  expect(await probeLocalBetaAccess(code,"recovery")).toBe(a);
  expect(await probeLocalBetaAccess(code,"invite")).toBeNull();
  expect(await resolved(aBefore)).toEqual([{user_id:a}]);
  expect(await completeLocalBetaAccess(code,"recovery",b,fake("cross-account"))).toBe(false);
  expect(await completeLocalBetaAccess(code,"recovery",a,fake("alpha-original"))).toBe(false);
  // Failure at the final key insertion must roll back both revocations and the one-time receipt.
  await expect(completeLocalBetaAccess(code,"recovery",a,fake("beta-original"))).rejects.toThrow();
  expect(await resolved(aBefore)).toEqual([{user_id:a}]);
  expect(await resolved(bBefore)).toEqual([{user_id:b}]);
  expect((await pendingGrant(code))[0].used_at).toBeNull();

  const outcomes = await Promise.all([
    completeLocalBetaAccess(code,"recovery",a,fake("alpha-replacement")),
    completeLocalBetaAccess(code,"recovery",a,fake("alpha-replacement")),
  ]);
  expect(outcomes.filter(Boolean)).toHaveLength(1);
  expect(await probeLocalBetaAccess(code,"recovery")).toBeNull();
  expect(await resolved(aBefore)).toEqual([]);
  expect(await resolved(bBefore)).toEqual([{user_id:b}]);
  expect(await createLocalBetaSessionAfterPasskey(a,"alpha-original",null,deadline())).toBeNull();
  const after = await createLocalBetaSessionAfterPasskey(a,"alpha-replacement",null,deadline());
  if (!after) throw new Error("Replacement could not sign in");
  expect(await resolved(after)).toEqual([{user_id:a}]);
  await expect((async()=>restricted`SELECT id FROM public.auth_sessions`)()).rejects.toMatchObject({errno:"42501"});
  expect(await restricted<{digest:string}[]>`SELECT digest FROM public.beta_access_grants`).toEqual([]);
});
