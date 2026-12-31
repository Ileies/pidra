// The launch list of the public homepage. Platform data: a visitor has no account, so there is no `user_id`.
import { check, pgTable, text } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { timestamptz } from "./columns";

/** One address waiting for the launch email, lower-cased. `dashboard/src/lib/server/launchList.ts` is the only reader and writer. */
export const launchSignups = pgTable("launch_signups", {
  email: text("email").primaryKey(),
  createdAt: timestamptz("created_at").notNull().default(sql`now()`),
}, (t) => [check("launch_signups_email_check", sql`${t.email} = lower(${t.email}) AND length(${t.email}) BETWEEN 3 AND 254`)]);
