// Identity table and the owner-column helpers; the schema matches the database after migrations 0001-0014.
import { sql } from "drizzle-orm";
import { check, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { pk, timestamptz } from "./columns";

export const users = pgTable("users", {
  id: pk(),
  email: text("email").notNull(),
  emailVerifiedAt: timestamptz("email_verified_at"),
  role: text("role").$type<"user" | "admin">().notNull().default("user"),
  status: text("status").$type<"active" | "suspended" | "deleting" | "demo">().notNull().default("active"),
  createdAt: timestamptz("created_at").notNull().default(sql`now()`),
  lastLoginAt: timestamptz("last_login_at"),
  deletedAt: timestamptz("deleted_at"),
}, (t) => [
  uniqueIndex("users_email_lower_uq").on(sql`lower(${t.email})`),
  check("users_role_check", sql`${t.role} IN ('user', 'admin')`),
  check("users_status_check", sql`${t.status} IN ('active', 'suspended', 'deleting', 'demo')`),
]);

/**
 * Owner column of a table that predates the tenancy cutover: NOT NULL and defaulted from the session's
 * `app.user_id`, so legacy writers need no `userId` (the owner bridge). Scoped stores still pass it explicitly.
 */
export const ownerId = () => scopedOwnerId().default(sql`CAST(nullif(current_setting('app.user_id', true), '') AS uuid)`);

/** Owner column of a table created after the cutover: NOT NULL, never defaulted. */
export const scopedOwnerId = () => uuid("user_id").references(() => users.id).notNull();
