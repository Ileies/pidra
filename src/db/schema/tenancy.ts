// Phase 1 expand: a NULL owner marks a legacy row awaiting backfill, never shared content.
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

/** Legacy inserts may omit this during expand. Scoped readers must match a verified, non-null ID. */
export const ownerId = () => uuid("user_id").references(() => users.id);

