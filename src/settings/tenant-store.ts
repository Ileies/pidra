// Callers choose a trusted account explicitly; missing preferences mean neutral defaults.
import { eq } from "drizzle-orm";
import { userSettings } from "../db/schema";
import { type TenantId } from "../db/tenant-id";
import { withPipelineUser } from "../db/tenant";
import { contentLanguageName, resolveContentLanguage, resolveUiLanguage } from "../config/languages";
import type { UserSettings } from "./store";

export async function loadTenantSettings(user: TenantId): Promise<UserSettings> {
  const [row] = await withPipelineUser(user, (tx) => tx.select({
    uiLanguage: userSettings.uiLanguage, contentLanguage: userSettings.contentLanguage,
  }).from(userSettings).where(eq(userSettings.userId, user)).limit(1));
  return { uiLanguage: resolveUiLanguage(row?.uiLanguage), contentLanguage: resolveContentLanguage(row?.contentLanguage) };
}

export async function loadTenantPromptLanguage(user: TenantId): Promise<string> {
  const { contentLanguage } = await loadTenantSettings(user);
  return contentLanguageName(contentLanguage);
}
