-- Account-local note identity. Preserve IDs and history in place; do not adopt any browser queue.
-- Apply only with stores and joins already scoped to (user_id, id).
DO $guard$
BEGIN
  IF current_setting('pidra.migration_enforce', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'account note identities require an explicit migration gate';
  END IF;
  LOCK TABLE public.notes, public.note_loads, public.note_revisions IN ACCESS EXCLUSIVE MODE;
  -- A stray global id index would still defeat independent offline-generated IDs. Do not remove
  -- unknown hand-applied indexes or unknown FK dependencies automatically.
  IF EXISTS (
    SELECT FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
    WHERE i.indrelid = 'public.notes'::regclass
      AND i.indisunique AND i.indnkeyatts = 1 AND a.attname = 'id'
      AND NOT EXISTS (
        SELECT FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = i.indrelid AND c.conindid = i.indexrelid
          AND c.contype = 'p' AND c.conname = 'notes_pkey'
      )
  ) THEN RAISE EXCEPTION 'review unexpected globally unique notes.id index before rekey'; END IF;
END
$guard$;

-- Both existing same-owner FKs point at the old composite UNIQUE index. Relink them explicitly
-- to the new primary key so both old indexes can be retired and future history remains scoped.
ALTER TABLE public.note_loads DROP CONSTRAINT note_loads_note_id_owner_fk;
ALTER TABLE public.note_revisions DROP CONSTRAINT note_revisions_note_id_owner_fk;
ALTER TABLE public.notes
  DROP CONSTRAINT notes_pkey,
  DROP CONSTRAINT notes_owner_id_uq,
  ADD CONSTRAINT notes_pkey PRIMARY KEY (user_id, id);
ALTER TABLE public.note_loads
  DROP CONSTRAINT note_loads_pkey,
  ADD CONSTRAINT note_loads_pkey PRIMARY KEY (user_id, note_id, step, run_date),
  ADD CONSTRAINT note_loads_note_id_owner_fk FOREIGN KEY (user_id, note_id)
    REFERENCES public.notes (user_id, id) ON DELETE CASCADE;
ALTER TABLE public.note_revisions
  ADD CONSTRAINT note_revisions_note_id_owner_fk FOREIGN KEY (user_id, note_id)
    REFERENCES public.notes (user_id, id) ON DELETE CASCADE;
