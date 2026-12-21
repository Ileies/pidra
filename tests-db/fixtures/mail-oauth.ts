// Shared by the mailbox OAuth db tests: the test encryption key, the app credentials the dashboard stub carries, a decrypter
// for what the writers store, and builders for the two kinds of mailbox. Pure helpers: safe to import before the test database exists.
import { createDecipheriv } from "node:crypto";

export const KEY_HEX = "ab".repeat(32);
export const APP = {
  MAIL_GOOGLE_CLIENT_ID: "google-app-id", MAIL_GOOGLE_CLIENT_SECRET: "google-app-secret",
  MAIL_MICROSOFT_CLIENT_ID: "ms-app-id", MAIL_MICROSOFT_CLIENT_SECRET: "ms-app-secret",
};

/** The layout `crypto.ts` writes: iv(12) + auth tag(16) + ciphertext, base64. */
export function decrypt(stored: string): string {
  const raw = Buffer.from(stored, "base64");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(KEY_HEX, "hex"), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf-8");
}

export const rejects = async (fn: () => Promise<unknown>) => {
  try { await fn(); } catch (err) { return err as Error; }
  throw new Error("expected a rejection");
};

export const oauthInput = (over: Partial<{ provider: "google" | "microsoft"; label: string; host: string; user: string; refreshToken: string }> = {}) => ({
  provider: "google" as const, label: "Work", host: "imap.gmail.com", user: "jane@gmail.test", folder: "", isNewsAccount: false,
  customInstructions: null, ignore: [] as string[], refreshToken: "refresh-secret", ...over,
});

export const passwordInput = (over: Partial<{ label: string; host: string; user: string; password: string }> = {}) => ({
  label: "Plain", host: "imap.example.test", user: "plain@example.test", password: "hunter2-secret", folder: "", isNewsAccount: false,
  customInstructions: null, ignore: [] as string[], ...over,
});
