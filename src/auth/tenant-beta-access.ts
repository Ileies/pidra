// One-time access grants (invite and recovery): issue, probe, redeem with a verified passkey, and the
// session mint that rechecks the passkey. The production flow (`dashboard/src/lib/server/joinAccess.ts`,
// `scripts/accounts.ts`) calls the unguarded functions; the `*Local*` wrappers keep the loopback fixture
// disabled except on a disposable account-scoped connection.
import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { usesDisposableTenantDatabase } from "../db";
import { authCredentials, authPin, authSessions, betaAccessGrants, users } from "../db/schema";
import { withPipelineUser } from "../db/tenant";
import { requireTenantId, type TenantId } from "../db/tenant-id";

export type AccessKind = "invite" | "recovery";
type GrantProof = Readonly<{ user: TenantId; digest: string }>;
export type ConfirmedCredential = Readonly<{
  credentialId: string; rpId: string; publicKey: string; counter: number; transports?: string[];
}>;

function assertFixture() {
  if (process.env.PIDRA_TENANT_ACCESS_FIXTURE !== "1" || !usesDisposableTenantDatabase()) {
    throw new Error("Beta access requires the disposable loopback fixture");
  }
}

/** Shape check only: the account is named inside the code, so the code never needs a lookup to find its row. */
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

/**
 * A new single-use code for an existing active account; only its SHA-256 digest is stored, so the
 * returned string is the one and only copy. Operator path: no HTTP route issues grants. Pass an
 * absolute expiry.
 */
export async function issueAccessGrant(user: TenantId, kind: AccessKind, expiresAt: Date): Promise<string> {
  const account = requireTenantId(user);
  const expiry = expiresAt.toISOString();
  const code = account+"."+randomBytes(32).toString("base64url");
  const proof = inspect(code)!;
  await withPipelineUser(account,async (tx) => {
    const [eligible] = await tx.select({id:users.id}).from(users).where(activeAccount(account));
    if (!eligible) throw new Error("No eligible account");
    await tx.insert(betaAccessGrants).values({userId:account,digest:proof.digest,kind,expiresAt:expiry});
  });
  return code;
}

/** The account a usable grant of this kind names, else null. A candidate for a short WebAuthn challenge, never a session or a consumed code. */
export async function probeAccessGrant(
  code:unknown, kind:AccessKind, allowed?:ReadonlySet<TenantId>,
): Promise<TenantId | null> {
  const proof = inspect(code);
  if (!proof || (allowed && !allowed.has(proof.user))) return null;
  const [grant] = await withPipelineUser(proof.user,(tx) => tx.select({user:betaAccessGrants.userId})
    .from(betaAccessGrants).innerJoin(users,eq(users.id,betaAccessGrants.userId))
    .where(and(usableGrant(proof,kind),activeAccount(proof.user))));
  return grant ? proof.user : null;
}

/** Which kind a usable grant is, so one link works for both. Null when the code is unusable. */
export async function probeAccessGrantKind(code: unknown): Promise<{ user: TenantId; kind: AccessKind } | null> {
  for (const kind of ["invite", "recovery"] as const) {
    const user = await probeAccessGrant(code, kind);
    if (user) return { user, kind };
  }
  return null;
}

const ACCESS_LOCK = (user: TenantId) => sql`SELECT pg_advisory_xact_lock(hashtextextended(${"local-beta-access:"+user},0))`;

/**
 * Only after a server WebAuthn verifier proved the new key for this exact user and origin. Consumes
 * the code, stores the credential (and `pinHash`, replacing any PIN) and, for a recovery, deletes the
 * account's old credentials and sessions, all in one transaction: a failure leaves everything as it was.
 * An invite needs an account with no passkey yet; a recovery needs one with at least one.
 */
export async function completeAccessGrant(
  code: unknown, kind: AccessKind, expected: TenantId, credential: ConfirmedCredential, pinHash?: string,
): Promise<boolean> {
  const proof = inspect(code);
  if (!proof || proof.user !== expected) return false;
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
      // digests; the role gets DELETE without any session-table SELECT privilege.
      await tx.delete(authSessions).where(sql`nullif(current_setting('app.user_id', true),'')::uuid = ${proof.user}::uuid`);
    }
    // Code consumption, replacement and any revocation commit together or all roll back.
    await tx.insert(authCredentials).values({userId:proof.user,...credential});
    if (pinHash) {
      await tx.insert(authPin).values({userId:proof.user,pinHash})
        .onConflictDoUpdate({target:authPin.userId,set:{pinHash,updatedAt:sql`now()`}});
    }
    return true;
  });
}

/** Recheck the very credential under the recovery lock before issuing a session for a verified PIN. */
export async function createSessionAfterPasskey(
  user: TenantId, credentialId: string, rpId: string, userAgent: string | null, expiry: Date,
): Promise<string | null> {
  const account = requireTenantId(user);
  const raw = randomBytes(32).toString("base64url");
  const digest = createHash("sha256").update(raw).digest("hex");
  return withPipelineUser(account,async (tx) => {
    await tx.execute(ACCESS_LOCK(account));
    const [key] = await tx.select({id:authCredentials.id}).from(authCredentials)
      .innerJoin(users,eq(users.id,authCredentials.userId)).where(and(
        activeAccount(account),eq(authCredentials.userId,account),
        eq(authCredentials.credentialId,credentialId),eq(authCredentials.rpId,rpId)));
    if (!key) return null;
    await tx.insert(authSessions).values({id:digest,userId:account,expiresAt:expiry.toISOString(),userAgent,lastSeenAt:sql`now()`});
    return raw;
  });
}

// --- loopback fixture wrappers: the same operations, refused unless the disposable fixture is on ---

/** Trusted, local operator/test fixture only; no HTTP issuance route. */
export async function issueLocalBetaAccess(user: TenantId, kind: AccessKind, expiresAt: Date): Promise<string> {
  assertFixture();
  return issueAccessGrant(user, kind, expiresAt);
}

export async function probeLocalBetaAccess(
  code:unknown, kind:AccessKind, allowed?:ReadonlySet<TenantId>,
): Promise<TenantId | null> {
  assertFixture();
  return probeAccessGrant(code, kind, allowed);
}

export async function completeLocalBetaAccess(
  code: unknown, kind: AccessKind, expected: TenantId, credential: ConfirmedCredential,
): Promise<boolean> {
  assertFixture();
  if (credential.rpId !== "localhost") return false;
  return completeAccessGrant(code, kind, expected, credential);
}

export async function createLocalBetaSessionAfterPasskey(
  user: TenantId, credentialId: string, userAgent: string | null, expiry: Date,
): Promise<string | null> {
  assertFixture();
  return createSessionAfterPasskey(user, credentialId, "localhost", userAgent, expiry);
}
