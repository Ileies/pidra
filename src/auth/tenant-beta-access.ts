// Disabled except on a disposable account-scoped connection. No e-mail sender or signup service.
import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { usesDisposableTenantDatabase } from "../db";
import { authCredentials, authSessions, betaAccessGrants, users } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import { requireTenantId, type TenantId } from "../db/tenant-id";

export type AccessKind = "invite" | "recovery";
type GrantProof = Readonly<{ user: TenantId; digest: string }>;
export type ConfirmedCredential = Readonly<{
  credentialId: string; rpId: "localhost"; publicKey: string; counter: number; transports?: string[];
}>;

function assertFixture() {
  if (process.env.PIDRA_TENANT_ACCESS_FIXTURE !== "1" || !usesDisposableTenantDatabase()) {
    throw new Error("Beta access requires the disposable loopback fixture");
  }
}

function inspect(code: unknown): GrantProof | null {
  if (typeof code !== "string" || code.length !== 80 || code[36] !== ".") return null;
  const secret = code.slice(37);
  if (!/^[A-Za-z0-9_-]{43}$/.test(secret) || Buffer.from(secret,"base64url").toString("base64url") !== secret) return null;
  try {
    const user = requireTenantId(code.slice(0,36));
    if (!code.startsWith(user+".")) return null;
    return {user,digest:createHash("sha256").update(code).digest("hex")};
  } catch { return null; }
}

const usableGrant = ({user,digest}: GrantProof, kind: AccessKind) => and(
  eq(betaAccessGrants.userId,user),eq(betaAccessGrants.digest,digest),eq(betaAccessGrants.kind,kind),
  isNull(betaAccessGrants.usedAt),gt(betaAccessGrants.expiresAt,sql`statement_timestamp()`),
);
const activeAccount = (user: TenantId) => and(
  eq(users.id,user),eq(users.status,"active"),isNotNull(users.emailVerifiedAt),isNull(users.deletedAt),
);

/** Trusted, local operator/test fixture only; no HTTP issuance route. Pass absolute expiry explicitly. */
export async function issueLocalBetaAccess(user: TenantId, kind: AccessKind, expiresAt: Date): Promise<string> {
  assertFixture();
  const account = requireTenantId(user);
  const expiry = expiresAt.toISOString();
  const code = account+"."+randomBytes(32).toString("base64url");
  const proof = inspect(code)!;
  await withPipelineUser(account,async (tx) => {
    const [eligible] = await tx.select({id:users.id}).from(users).where(activeAccount(account));
    if (!eligible) throw new Error("No eligible fixture account");
    await tx.insert(betaAccessGrants).values({userId:account,digest:proof.digest,kind,expiresAt:expiry});
  });
  return code;
}

/** A candidate for a short WebAuthn challenge, never a logged-in session or a consumed code. */
export async function probeLocalBetaAccess(
  code:unknown, kind:AccessKind, allowed?:ReadonlySet<TenantId>,
): Promise<TenantId | null> {
  assertFixture();
  const proof = inspect(code);
  if (!proof || (allowed && !allowed.has(proof.user))) return null;
  const [grant] = await withPipelineUser(proof.user,(tx) => tx.select({user:betaAccessGrants.userId})
    .from(betaAccessGrants).innerJoin(users,eq(users.id,betaAccessGrants.userId))
    .where(and(usableGrant(proof,kind),activeAccount(proof.user))));
  return grant ? proof.user : null;
}

const ACCESS_LOCK = (user: TenantId) => sql`SELECT pg_advisory_xact_lock(hashtextextended(${"local-beta-access:"+user},0))`;

/** Only after a server WebAuthn verifier proves the new key for this exact user/origin. */
export async function completeLocalBetaAccess(
  code: unknown, kind: AccessKind, expected: TenantId, credential: ConfirmedCredential,
): Promise<boolean> {
  assertFixture();
  const proof = inspect(code);
  if (!proof || proof.user !== expected || credential.rpId !== "localhost") return false;
  return withPipelineUser(proof.user,async (tx) => {
    await tx.execute(ACCESS_LOCK(proof.user));
    const [account] = await tx.select({id:users.id}).from(users).where(activeAccount(proof.user));
    if (!account) return false;
    const [existing] = await tx.select({id:authCredentials.id}).from(authCredentials)
      .where(eq(authCredentials.userId,proof.user)).limit(1);
    if ((kind === "invite" && existing) || (kind === "recovery" && !existing)) return false;
    if (kind === "recovery") {
      const [oldKey] = await tx.select({id:authCredentials.id}).from(authCredentials).where(and(
        eq(authCredentials.userId,proof.user),eq(authCredentials.credentialId,credential.credentialId)));
      if (oldKey) return false;
    }
    const [used] = await tx.update(betaAccessGrants).set({usedAt:sql`statement_timestamp()`})
      .where(usableGrant(proof,kind)).returning({digest:betaAccessGrants.digest});
    if (!used) return false;
    if (kind === "recovery") {
      await tx.delete(authCredentials).where(eq(authCredentials.userId,proof.user));
      // The exact scoped forced-RLS policy is the row limit. Do not select or return bearer
      // digests; the fixture role gets DELETE without any session-table SELECT privilege.
      await tx.delete(authSessions).where(sql`nullif(current_setting('app.user_id', true),'')::uuid = ${proof.user}::uuid`);
    }
    // Code consumption, replacement and any revocation commit together or all roll back.
    await tx.insert(authCredentials).values({userId:proof.user,...credential});
    return true;
  });
}

/** Recheck the very credential under the recovery lock before issuing a session for a verified PIN. */
export async function createLocalBetaSessionAfterPasskey(
  user: TenantId, credentialId: string, userAgent: string | null, expiry: Date,
): Promise<string | null> {
  assertFixture();
  const account = requireTenantId(user);
  const raw = randomBytes(32).toString("base64url");
  const digest = createHash("sha256").update(raw).digest("hex");
  return withPipelineUser(account,async (tx) => {
    await tx.execute(ACCESS_LOCK(account));
    const [key] = await tx.select({id:authCredentials.id}).from(authCredentials)
      .innerJoin(users,eq(users.id,authCredentials.userId)).where(and(
        activeAccount(account),eq(authCredentials.userId,account),
        eq(authCredentials.credentialId,credentialId),eq(authCredentials.rpId,"localhost")));
    if (!key) return null;
    await tx.insert(authSessions).values({id:digest,userId:account,expiresAt:expiry.toISOString(),userAgent,lastSeenAt:sql`now()`});
    return raw;
  });
}
