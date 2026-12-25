import { eq } from "drizzle-orm";
import { userSettings } from "../db/schema";
import type { TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { resolveContentLanguage, resolveUiLanguage, contentLanguageName, type ContentLanguage, type UiLanguage } from "../config/languages";
import type { PromptVars } from "../ai/prompt-vars";
import type { NewsHome } from "./news-home";

export interface UserSettings {
  uiLanguage: UiLanguage;
  contentLanguage: ContentLanguage;
}

/**
 * The account's settings, every value resolved through the allowlist. A missing row, or a stored
 * code that is not on the list any more, reads as the default rather than as an error.
 */
export async function loadSettings(user: TenantId): Promise<UserSettings> {
  const [row] = await withPipelineUser(user, (tx) => tx.select({
    uiLanguage: userSettings.uiLanguage, contentLanguage: userSettings.contentLanguage,
  }).from(userSettings).where(eq(userSettings.userId, user)).limit(1));
  return {
    uiLanguage: resolveUiLanguage(row?.uiLanguage),
    contentLanguage: resolveContentLanguage(row?.contentLanguage),
  };
}

/** The account's own news home, or null while none is stored. What null means per account is `newsEnvFor`'s call (`src/news/config.ts`). */
export async function loadNewsHome(user: TenantId): Promise<NewsHome | null> {
  const [row] = await withPipelineUser(user, (tx) => tx.select({
    country: userSettings.homeCountry, city: userSettings.homeCity, region: userSettings.homeRegion, alsoCountries: userSettings.alsoCountries,
  }).from(userSettings).where(eq(userSettings.userId, user)).limit(1));
  return row?.country ? { country: row.country, city: row.city, region: row.region, alsoCountries: row.alsoCountries ?? [] } : null;
}

/** The values for the `{{tag}}`s in prompt text. Read per call, like the prompts: a change applies to the next run. */
export async function loadPromptVars(user: TenantId): Promise<PromptVars> {
  const { contentLanguage } = await loadSettings(user);
  return { language: contentLanguageName(contentLanguage) };
}
