/**
 * Opens the page a sign-in was meant for (the login page's `?redirect=` target). Kept apart from
 * `login/+page.svelte` so the fallback is testable without the passkey and PIN steps.
 */
import { goto } from "$app/navigation";

/**
 * `goto()` resolves page routes only and throws `navigation_route_missing` for anything else: an
 * endpoint (the mail OAuth callback is a `+server.ts`) or a path that does not exist. The session is
 * already minted at this point, so the fallback is a full page load that the server answers itself,
 * with the app's own 404 page when nothing is there. `assign` is a parameter for tests.
 */
export async function openAfterSignIn(
  target: string,
  assign: (url: string) => void = (url) => location.assign(url),
): Promise<void> {
  try {
    await goto(target, { invalidateAll: true });
  } catch {
    assign(target);
  }
}
