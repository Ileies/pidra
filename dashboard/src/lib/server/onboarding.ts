// What a new account has set up so far, for the welcome page's checklist and the report page before
// the first briefing. Read-only counts under the account's scope; the writes are the existing settings
// stores and the bridge's starter questions.
import type { Onboarding } from "#lib/onboarding.js";
import { userQuery } from "#lib/server/postgres.js";
import type { TenantId } from "$pipeline/db/tenant-id";

export async function onboardingState(user: TenantId): Promise<Onboarding> {
  const [row] = await userQuery(user)<{
    language_chosen: boolean; email_accounts: number; feeds: number; questions: number; open_questions: number;
    reports: number; joined_at: Date | string | null;
  }>`
    SELECT
      EXISTS (SELECT 1 FROM public.user_settings WHERE user_id = ${user}) AS language_chosen,
      (SELECT count(*)::int FROM public.email_accounts WHERE user_id = ${user}) AS email_accounts,
      (SELECT count(*)::int FROM public.rss_feeds WHERE user_id = ${user}) AS feeds,
      (SELECT count(*)::int FROM public.questions WHERE user_id = ${user}) AS questions,
      (SELECT count(*)::int FROM public.questions WHERE user_id = ${user} AND status = 'open') AS open_questions,
      (SELECT count(*)::int FROM public.daily_reports WHERE user_id = ${user}) AS reports,
      (SELECT min(created_at) FROM public.auth_credentials WHERE user_id = ${user}) AS joined_at
  `;
  return {
    languageChosen: row!.language_chosen,
    emailAccounts: row!.email_accounts,
    feeds: row!.feeds,
    questions: row!.questions,
    openQuestions: row!.open_questions,
    reports: row!.reports,
    joinedAt: row!.joined_at ? new Date(row!.joined_at).toISOString() : null,
  };
}
