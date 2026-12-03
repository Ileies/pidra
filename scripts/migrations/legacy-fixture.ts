// A data-free snapshot of the last single-user schema. The rehearsal clones template0, not the
// current ORM schema; otherwise newly added columns would already exist and conceal migration bugs.
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { assertFixtureConnection } from "./runner";

/** Never inspect DATABASE_URL or accept another named DB, a password, query parameters, a socket
 * or remote host. The only caller-supplied address is the synthetic harness's local admin URL. */
export async function createLegacyDatabase(raw: string): Promise<{ sql: SQL; url: string; close(): Promise<void> }> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error("A local throwaway Postgres harness is required"); }
  if (!["postgres:", "postgresql:"].includes(u.protocol) || u.hostname !== "127.0.0.1" || !u.port || u.pathname !== "/postgres"
    || u.username !== "test" || u.password || u.search || u.hash) throw new Error("Not a local throwaway Postgres harness");
  const name = `t_${randomBytes(8).toString("hex")}`;
  const admin = new SQL(u.href, { max: 1 });
  u.pathname = `/${name}`;
  const sql = new SQL(u.href, { max: 1 });
  let created = false;
  const close = async () => {
    try {
      await sql.close();
      if (created) await admin.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
    } finally { await admin.close(); }
  };
  try {
    await admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE template0`);
    created = true;
    const ddl = await Bun.file(new URL("./fixtures/legacy-f30ceeb.sql", import.meta.url)).text();
    await sql.begin(async (tx) => {
      await assertFixtureConnection(tx);
      await tx.unsafe(ddl);
    });
  } catch (err) {
    await close();
    throw err;
  }
  return { sql, url: u.href, close };
}
