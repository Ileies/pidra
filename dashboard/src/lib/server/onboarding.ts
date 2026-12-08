// What a new account has set up so far, for the welcome page's checklist. Read-only counts under
// the account's scope; the writes are the existing settings stores and the bridge's starter questions.
import { userQuery } from "#lib/server/postgres.js";
import type { TenantId } from "$pipeline/db/tenant-id";

export interface OnboardingState {
  /** The account saved a content language (the default alone does not count). */
  languageChosen: boolean;
  emailAccounts: number;
  feeds: number;
  /** Questions of any status: the starter set was seeded, or the pipeline already asked some. */
  questions: number;
  reports: number;
}

export async function onboardingState(user: TenantId): Promise<OnboardingState> {
  const [row] = await userQuery(user)<{ language_chosen: boolean; email_accounts: number; feeds: number; questions: number; reports: number }>`
    SELECT
      EXISTS (SELECT 1 FROM public.user_settings WHERE user_id = ${user}) AS language_chosen,
      (SELECT count(*)::int FROM public.email_accounts WHERE user_id = ${user}) AS email_accounts,
      (SELECT count(*)::int FROM public.rss_feeds WHERE user_id = ${user}) AS feeds,
      (SELECT count(*)::int FROM public.questions WHERE user_id = ${user}) AS questions,
      (SELECT count(*)::int FROM public.daily_reports WHERE user_id = ${user}) AS reports
  `;
  return {
    languageChosen: row!.language_chosen,
    emailAccounts: row!.email_accounts,
    feeds: row!.feeds,
    questions: row!.questions,
    reports: row!.reports,
  };
}
