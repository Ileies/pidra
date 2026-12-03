// Guards client-chosen note IDs: the primary key must be (user_id, id) so an ID never probes another account.
import { sql } from "drizzle-orm";
import type { TenantTransaction } from "../db/tenant";

/** An older DB must not turn a client-chosen ID into a cross-account existence check. */
export async function requireAccountNoteKey(tx: TenantTransaction): Promise<void> {
  const [contract] = await tx.execute<{ active: boolean }>(sql`
    SELECT relation.relrowsecurity AND relation.relforcerowsecurity AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint key
      WHERE key.conrelid = relation.oid AND key.contype = 'p'
        AND key.conkey = ARRAY[owner.attnum, identifier.attnum]
    ) AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_index i
      WHERE i.indrelid = relation.oid AND i.indisunique
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.unnest(i.indkey) WITH ORDINALITY AS field(attnum,position)
          WHERE field.position <= i.indnkeyatts AND field.attnum = owner.attnum
        )
    ) AS active
    FROM pg_catalog.pg_class relation
    JOIN pg_catalog.pg_attribute owner ON owner.attrelid = relation.oid AND owner.attname = 'user_id'
    JOIN pg_catalog.pg_attribute identifier ON identifier.attrelid = relation.oid AND identifier.attname = 'id'
    WHERE relation.oid = 'public.notes'::regclass
  `);
  if (contract?.active !== true) throw new Error("Account-scoped note IDs unavailable");
}
