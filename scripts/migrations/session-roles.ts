// Create disposable roles only inside the synthetic migration harness, never persistent users.
import type { SQL } from "bun";
import { assertFixtureConnection } from "./runner";

export type SessionRoles = Readonly<{ definer: string; execute: string }>;

export async function makeFixtureSessionRoles(db: SQL): Promise<SessionRoles> {
  const part = crypto.randomUUID().replaceAll("-", "");
  const roles = { definer: "session_definer_" + part, execute: "session_execute_" + part };
  await db.begin(async (tx) => {
    await assertFixtureConnection(tx);
    for (const role of Object.values(roles)) {
      await tx.unsafe("CREATE ROLE " + role + " NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION");
    }
  });
  return roles;
}
