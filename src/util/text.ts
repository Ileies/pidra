// Built from escaped strings rather than literal characters so this source stays pure ASCII:
// a lone surrogate or a raw control byte pasted into a source file is invisible and fragile.
const LONE_HIGH_SURROGATE = new RegExp("[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])", "g");
const LONE_LOW_SURROGATE = new RegExp("(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]", "g");
// C0 controls and DEL, keeping tab (09), newline (0A) and carriage return (0D).
const CONTROL_CHARS = new RegExp("[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]", "g");

/** The message of a caught value, which is not always an Error. */
export function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Collapses every run of whitespace to one space, trims, and cuts to `max` characters. */
export function squash(text: string | null | undefined, max = Infinity): string {
  return (text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * Text from outside (a mail subject, an extracted claim) as one line inside a report written by code: no
 * emphasis, link, code span, tag or HTML comment, which the report parser, the refs resolver or the page
 * would read as structure. Anything but a string is "".
 */
export function inlineText(value: unknown, max = Infinity): string {
  if (typeof value !== "string") return "";
  const text = squash(value
    .replace(/<!--|-->/g, "")
    .replace(/<+(?=[a-z/!?])/gi, "")
    .replace(/[*`\\]/g, "")
    .replace(/\[/g, "(").replace(/\]/g, ")")
    // A bare address would become a link too.
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/(?:www\.)?|\bwww\./gi, ""), max);
  // The cut can halve an emoji, and jsonb rejects the half that is left.
  return stripControlChars(text).trim();
}

/**
 * Removes unpaired UTF-16 surrogates and stray control bytes.
 *
 * Both ends of the pipeline need this. Inbound: real mail and newsletter HTML contains these
 * bytes, and they survive JSON.stringify as escapes the OpenAI API rejects with "Invalid body:
 * failed to parse JSON value". Outbound: a model once emitted an entity name with NUL bytes as
 * separators, and Postgres rejects 0x00 in `text` with `invalid byte sequence for encoding
 * "UTF8"` - which failed a whole batch insert on account of one row.
 */
export function stripControlChars(text: string): string {
  return text
    .replace(LONE_HIGH_SURROGATE, "")
    .replace(LONE_LOW_SURROGATE, "")
    .replace(CONTROL_CHARS, "");
}
