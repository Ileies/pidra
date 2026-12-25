/**
 * `user_settings` reads and writes for the language, news home and Brave key fields on `/settings`, the single writer.
 *
 * Request values are untrusted: a home goes through `parseNewsHome` (`src/settings/news-home.ts`),
 * and both languages are checked against the allowlist in
 * `src/config/languages.ts` before touching SQL and only the code is stored. Defense in depth: the
 * pipeline re-resolves it through the allowlist before a prompt (`src/settings/store.ts`) and the
 * table's CHECKs refuse anything but a two-letter code.
 */

import { encryptSecret } from "#lib/server/crypto.js";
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
import { NewsHomeError, parseNewsHome, type NewsHome } from "$pipeline/settings/news-home";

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

interface HomeRow { country: string | null; city: string | null; region: string | null; also: string[] | null }

const mapHome = (row?: HomeRow): NewsHome | null =>
  row?.country ? { country: row.country, city: row.city, region: row.region, alsoCountries: row.also ?? [] } : null;

/** The account's stored news home, or null while none is set. */
export async function loadHome(user: TenantId): Promise<NewsHome | null> {
  const [row] = await userQuery(user)<HomeRow>`
    SELECT home_country AS country, home_city AS city, home_region AS region, also_countries AS also
    FROM public.user_settings WHERE user_id = ${user}
  `;
  return mapHome(row);
}

/** Replaces the whole home (its fields only make sense together); no country clears it. Leaves the languages alone. */
export async function saveHome(user: TenantId, input: Parameters<typeof parseNewsHome>[0]): Promise<NewsHome | null> {
  let home: NewsHome | null;
  try {
    home = parseNewsHome(input);
  } catch (err) {
    if (err instanceof NewsHomeError) throw new SettingsError(err.message);
    throw err;
  }
  const [row] = await userQuery(user)<HomeRow>`
    INSERT INTO public.user_settings (user_id, home_country, home_city, home_region, also_countries)
    VALUES (${user}, ${home?.country ?? null}, ${home?.city ?? null}, ${home?.region ?? null}, ${home?.alsoCountries ?? null}::jsonb)
    ON CONFLICT (user_id) DO UPDATE
      SET home_country = excluded.home_country, home_city = excluded.home_city,
          home_region = excluded.home_region, also_countries = excluded.also_countries,
          updated_at = now()
    RETURNING home_country AS country, home_city AS city, home_region AS region, also_countries AS also
  `;
  return mapHome(row);
}

export async function hasBraveKey(user: TenantId): Promise<boolean> {
  const [row] = await userQuery(user)<{ stored: boolean }>`
    SELECT brave_api_key IS NOT NULL AS stored FROM public.user_settings WHERE user_id = ${user}
  `;
  return row?.stored ?? false;
}

/** Stores the account's Brave API key encrypted, or removes it when empty. Returns whether one is stored now. */
export async function saveBraveKey(user: TenantId, input: unknown): Promise<boolean> {
  const key = typeof input === "string" ? input.trim() : null;
  // Sent as a request header, so only printable ASCII without spaces can be a key.
  if (key === null || (key !== "" && !/^[\x21-\x7e]{16,200}$/.test(key))) throw new SettingsError("That does not look like a Brave API key.");
  const secret = key === "" ? null : encryptSecret(key);
  await userQuery(user)`
    INSERT INTO public.user_settings (user_id, brave_api_key) VALUES (${user}, ${secret})
    ON CONFLICT (user_id) DO UPDATE SET brave_api_key = excluded.brave_api_key, updated_at = now()
  `;
  return secret !== null;
}
