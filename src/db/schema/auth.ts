import { check, index, integer, pgTable, primaryKey, text, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createdAt, jsonb, pk, timestamptz, updatedAt } from "./columns";
import { users, ownerId } from "./tenancy";

/**
 * One registered WebAuthn passkey; `dashboard/src/lib/server/auth.ts` is the only writer. `rpId`
 * scopes every read to its relying party, because dev (`localhost`) and prod share this table.
 */
export const authCredentials = pgTable("auth_credentials", {
  userId: ownerId(),
  id: pk(),
  credentialId: text("credential_id").unique().notNull(),
  rpId: text("rp_id").notNull(),
  publicKey: text("public_key").notNull(),
  counter: integer("counter").notNull().default(0),
  deviceLabel: text("device_label"),
  transports: jsonb("transports").$type<string[]>(),
  createdAt: createdAt(),
  lastUsedAt: timestamptz("last_used_at"),
}, (t) => [index("auth_credentials_user_id_idx").on(t.userId)]);

/** The PIN, checked after a passkey assertion succeeded: one mutable row per account (`user_id` is the key), replaced in place. */
export const authPin = pgTable("auth_pin", {
  userId: ownerId(),
  id: uuid("id").notNull().default(sql`gen_random_uuid()`),
  pinHash: text("pin_hash").notNull(),
  updatedAt: updatedAt(),
}, (t) => [index("auth_pin_user_id_idx").on(t.userId), primaryKey({ name: "auth_pin_pkey", columns: [t.userId] })]);

/** A logged-in session. `id` is the SHA-256 hash of the raw token the cookie carries. */
export const authSessions = pgTable("auth_sessions", {
  userId: ownerId(),
  id: text("id").primaryKey(),
  createdAt: createdAt(),
  expiresAt: timestamptz("expires_at").notNull(),
  lastSeenAt: timestamptz("last_seen_at"),
  userAgent: text("user_agent"),
}, (t) => [index("auth_sessions_user_id_idx").on(t.userId)]);

/** Opaque, account-bound one-time grants. Browser secrets are never persisted. */
export const betaAccessGrants = pgTable("beta_access_grants", {
  userId: uuid("user_id").references(() => users.id).notNull(),
  digest: text("digest").notNull(),
  kind: text("kind").$type<"invite"|"recovery">().notNull(),
  createdAt: timestamptz("created_at").notNull().default(sql`statement_timestamp()`),
  expiresAt: timestamptz("expires_at").notNull(),
  usedAt: timestamptz("used_at"),
}, (t) => [
  primaryKey({columns:[t.userId,t.digest]}),
  check("beta_access_grants_kind_check",sql`${t.kind} IN ('invite','recovery')`),
  check("beta_access_grants_digest_check",sql`${t.digest} ~ '^[0-9a-f]{64}$'`),
  check("beta_access_grants_expiry_check",sql`isfinite(${t.createdAt}) AND isfinite(${t.expiresAt}) AND ${t.expiresAt} > ${t.createdAt}`),
  check("beta_access_grants_used_check",sql`${t.usedAt} IS NULL OR
    (isfinite(${t.usedAt}) AND ${t.usedAt} >= ${t.createdAt} AND ${t.usedAt} < ${t.expiresAt})`),
]);
