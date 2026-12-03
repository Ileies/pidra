/**
 * `user_settings` reads and writes for the language fields on `/settings`, the single writer.
 *
 * Request values are untrusted: both are checked against the allowlist in
 * `src/config/languages.ts` before touching SQL and only the code is stored. Defense in depth: the
 * pipeline re-resolves it through the allowlist before a prompt (`src/settings/store.ts`) and the
 * table's CHECKs refuse anything but a two-letter code.
 */

import { userQuery } from "#lib/server/postgres.js";
import {
  DEFAULT_LANGUAGE,
  isContentLanguage,
  isUiLanguage,
  resolveContentLanguage,
  resolveUiLanguage,
  type ContentLanguage,
  type UiLanguage,
} from "$pipeline/config/languages";
import type { TenantId } from "$pipeline/db/tenant-id";

export class SettingsError extends Error {}

export interface UserSettings {
  uiLanguage: UiLanguage;
  contentLanguage: ContentLanguage;
}

interface LanguageRow { ui_language: string; content_language: string }

function map(row?: LanguageRow): UserSettings {
  return { uiLanguage: resolveUiLanguage(row?.ui_language), contentLanguage: resolveContentLanguage(row?.content_language) };
}

export async function loadSettings(user: TenantId): Promise<UserSettings> {
  const [row] = await userQuery(user)<LanguageRow>`
    SELECT ui_language, content_language FROM public.user_settings WHERE user_id = ${user}
  `;
  return map(row);
}

/** Omitted fields keep the stored value; two simultaneous patches cannot overwrite each other. */
export async function saveLanguages(user: TenantId, patch: { uiLanguage?: unknown; contentLanguage?: unknown }): Promise<UserSettings> {
  if (patch.uiLanguage !== undefined && !isUiLanguage(patch.uiLanguage)) {
    throw new SettingsError("That interface language is not available.");
  }
  if (patch.contentLanguage !== undefined && !isContentLanguage(patch.contentLanguage)) {
    throw new SettingsError("That content language is not available.");
  }
  const ui = patch.uiLanguage ?? null;
  const content = patch.contentLanguage ?? null;
  const [row] = await userQuery(user)<LanguageRow>`
    INSERT INTO public.user_settings (user_id, ui_language, content_language)
    VALUES (${user}, coalesce(${ui}, ${DEFAULT_LANGUAGE}), coalesce(${content}, ${DEFAULT_LANGUAGE}))
    ON CONFLICT (user_id) DO UPDATE
      SET ui_language = coalesce(${ui}, user_settings.ui_language),
          content_language = coalesce(${content}, user_settings.content_language),
          updated_at = now()
    RETURNING ui_language, content_language
  `;
  return map(row);
}
