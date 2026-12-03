// Preserve the current opaque cookie format; never store the raw bearer token in Postgres.
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export async function hashToken(raw: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return Buffer.from(digest).toString("hex");
}

export function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

export function couldBeSessionToken(raw: unknown): raw is string {
  return typeof raw === "string" && /^[A-Za-z0-9_-]{43}$/.test(raw);
}
