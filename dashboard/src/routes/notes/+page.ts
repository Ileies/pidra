import type { PageLoad } from "./$types";
import { localProfileMode } from "#lib/offline/profile-mode.js";
import { profileLocalView, profilePending, profileRows } from "#lib/offline/profile-runtime.js";
import { overlayProfileNotes } from "#lib/offline/profile-notes.js";
import type { NoteRow } from "#lib/notes/api.js";
import type { Intent } from "#lib/offline/intents.js";
import { mirrorEmpty, notes } from "#lib/offline/repo.js";

/**
 * Mirrored, local-first, client-rendered (no `+page.server.ts`). Writes go through `/api/notes`
 * (the bridge, keeping `src/notes/store.ts` the single writer), not form actions.
 *
 * Returns every note and leaves search, scope, sort and view to the page (`filterNotes`), so a
 * keystroke in the search box does not re-run this load.
 */
export const ssr = false;

export const load: PageLoad = async ({ depends }) => {
  if (localProfileMode) {
    const { profile, ready } = await profileLocalView(depends, "notes");
    const [rows, pending, failed] = await Promise.all([
      profileRows<NoteRow>("notes", profile), profilePending(profile), profilePending(profile, true),
    ]);
    return { notes: overlayProfileNotes(rows, pending), mirrorEmpty: !ready, profile, profilePending: pending, profileFailed: failed };
  }
  const [all, empty] = await Promise.all([notes(depends), mirrorEmpty()]);
  return { notes: all, mirrorEmpty: empty, profile: null, profilePending: [] as Intent[], profileFailed: [] as Intent[] };
};
