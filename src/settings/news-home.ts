/**
 * An account's news home (`user_settings.home_*`): its shape, the countries on offer and the check
 * for untrusted input. Shared by the settings writer, the `/settings` form and `news/config.ts`.
 * Pure and browser-safe.
 */

export interface NewsHome {
  /** ISO 3166-1 alpha-2, upper case. */
  country: string;
  city: string | null;
  region: string | null;
  /** Further countries whose national headlines matter. Never contains `country`. */
  alsoCountries: string[];
}

export const MAX_ALSO_COUNTRIES = 5;
const MAX_PLACE_LENGTH = 80;
const COUNTRY_CODE = /^[A-Z]{2}$/;

/** The English name of a region code, or null for a code that names no country ("XX"). */
export function countryName(code: string): string | null {
  if (!COUNTRY_CODE.test(code)) return null;
  try {
    return new Intl.DisplayNames(["en"], { type: "region", fallback: "none" }).of(code) ?? null;
  } catch {
    return null;
  }
}

/** Codes `Intl` can name that are retired, a grouping or a test value rather than a country to live in. */
const NOT_A_HOME = new Set(
  "AC AN BU CP CQ CS DD DG DY EA EU EZ FX HV IC NH QO RH SU TA TP UK UN VD XA XB YD YU ZR ZZ".split(" "),
);

const LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];

/** Every country an account can choose, by English name. */
export const HOME_COUNTRIES: readonly { code: string; name: string }[] = LETTERS
  .flatMap((a) => LETTERS.map((b) => a + b))
  .flatMap((code) => {
    const name = NOT_A_HOME.has(code) ? null : countryName(code);
    return name ? [{ code, name }] : [];
  })
  .sort((a, b) => a.name.localeCompare(b.name, "en"));

const CHOICES = new Set(HOME_COUNTRIES.map((c) => c.code));

export class NewsHomeError extends Error {}

function place(value: unknown, what: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new NewsHomeError(`That ${what} is not valid.`);
  const text = value.trim();
  // These reach search queries and prompts, so only what a place name is written with gets through.
  if (text.length > MAX_PLACE_LENGTH || !/^[\p{L}\p{M}\p{N} .,'’()/-]*$/u.test(text)) throw new NewsHomeError(`That ${what} is not valid.`);
  return text || null;
}

/** Request input as a home, or null when no country is given, which clears it. Throws `NewsHomeError`. */
export function parseNewsHome(input: { country?: unknown; city?: unknown; region?: unknown; alsoCountries?: unknown }): NewsHome | null {
  if (input.country === null || input.country === undefined || input.country === "") return null;
  if (typeof input.country !== "string" || !CHOICES.has(input.country)) throw new NewsHomeError("Choose a country from the list.");
  const also = input.alsoCountries ?? [];
  if (!Array.isArray(also) || !also.every((code) => typeof code === "string" && CHOICES.has(code))) {
    throw new NewsHomeError("Choose the other countries from the list.");
  }
  const alsoCountries = [...new Set(also as string[])].filter((code) => code !== input.country);
  if (alsoCountries.length > MAX_ALSO_COUNTRIES) throw new NewsHomeError(`Choose at most ${MAX_ALSO_COUNTRIES} other countries.`);
  return { country: input.country, city: place(input.city, "city"), region: place(input.region, "region"), alsoCountries };
}
