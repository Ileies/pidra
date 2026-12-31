import type { PageServerLoad } from "./$types";
import { OPERATOR_ADDRESS, OPERATOR_DETAILS, OPERATOR_EMAIL, OPERATOR_NAME } from "$app/env/private";

const parts = (value: string | undefined, separator: string) =>
  (value ?? "").split(separator).map((part) => part.trim()).filter(Boolean);

/**
 * `/imprint`: who runs this installation, for visitors and readers alike. The details are personal data and this
 * repository is public, so they come from the server's environment (`OPERATOR_*`, `.env.example`), read per request.
 */
export const load: PageServerLoad = () => ({
  name: OPERATOR_NAME?.trim() ?? "",
  address: parts(OPERATOR_ADDRESS, ","),
  email: OPERATOR_EMAIL?.trim() ?? "",
  details: parts(OPERATOR_DETAILS, ";"),
});
