import { expect, test } from "bun:test";
import { parseImapMessage, prepareImapMessage, type ImapMessagePolicy } from "../src/ingest/imap-message";

const policy: ImapMessagePolicy = {
  accountId: "fixture@example.invalid", mailboxKind: "news", ignore: ["Mute@EXAMPLE.INVALID"],
  newsletterConfig: {
    addresses: { "editor@weekly.example.invalid": "Editor Brief" },
    domains: { "weekly.example.invalid": "Example Weekly" },
  },
  rssSourceNames: new Set(["Example Weekly"]),
};

async function mail(
  from: string, opts: { headers?: string[]; body?: string; html?: boolean; undated?: boolean; noId?: boolean } = {},
) {
  const headers = [
    `From: ${from}`, "Subject: Synthetic message", "To: fixture@example.invalid",
    ...(opts.noId ? [] : ["Message-ID: <duplicate-for-fixture@example.invalid>"]),
    ...(opts.undated ? [] : ["Date: Tue, 07 Apr 2026 03:45:00 +0200"]),
    `Content-Type: text/${opts.html ? "html" : "plain"}; charset=utf-8`,
    ...(opts.headers ?? []),
  ];
  return parseImapMessage(Buffer.from(`${headers.join("\r\n")}\r\n\r\n${opts.body ?? "Synthetic body"}`));
}

test("emits only a mail projection, with real HTML cleanup, sender and own routing metadata", async () => {
  const parsed = await mail("Editor <Editor@WEEKLY.EXAMPLE.INVALID>", { html: true,
    body: '<style>.body{color:red}</style><script>alert("ignored")</script><p>Example &amp; <b>content</b></p><img src="https://tracking.example.invalid/x.gif">',
  });
  const row = prepareImapMessage(parsed, policy);
  expect(row).toEqual({
    kind: "item", newsletterSourceToCheck: "Editor Brief",
    item: {
      accountId: policy.accountId, messageId: "<duplicate-for-fixture@example.invalid>",
      sourceType: "newsletter", sourceName: "Editor Brief", receivedAt: "2026-04-07T01:45:00.000Z",
      rawContent: 'Subject: Synthetic message\nFrom: "Editor" <Editor@WEEKLY.EXAMPLE.INVALID>\n\nExample & content',
    },
  });
  expect(prepareImapMessage(parsed, { ...policy, mailboxKind: "personal" })).toMatchObject({
    kind: "item", newsletterSourceToCheck: null,
    item: { sourceType: "personal_email", sourceName: "editor@weekly.example.invalid" },
  });
});

test("drop priority mirrors IMAP, and only eligible newsletters carry a legacy unsubscribe marker", async () => {
  const system = await mail("System <no-reply@substack.com>");
  expect(prepareImapMessage(system, policy, () => { throw new Error("system drop precedes duplicate checks"); })).toMatchObject({
    kind: "drop", drop: { reason: "substack_system", sourceName: null }, newsletterSourceToCheck: null,
  });
  const ignored = await mail("Mute <mute@example.invalid>");
  expect(prepareImapMessage(ignored, policy, () => { throw new Error("ignore drop precedes duplicate checks"); })).toMatchObject({
    kind: "drop", drop: { reason: "ignored_sender", sourceName: null }, newsletterSourceToCheck: null,
  });
  const newsletter = await mail("Weekly <mail@weekly.example.invalid>");
  expect(prepareImapMessage(newsletter, policy, (id) => id === newsletter.messageId)).toEqual({ kind: "duplicate" });
  expect(prepareImapMessage(newsletter, policy)).toMatchObject({
    kind: "drop", drop: { reason: "covered_by_rss", sourceName: "Example Weekly" }, newsletterSourceToCheck: null,
  });
  const emptyBulk = await mail("Other Brief <news@else.example.invalid>", {
    headers: ["List-Id: <unrelated.example.invalid>"], body: "",
  });
  expect(prepareImapMessage(emptyBulk, policy)).toMatchObject({
    kind: "drop", drop: { reason: "empty_content", sourceType: "newsletter", sourceName: "Other Brief" },
    newsletterSourceToCheck: "Other Brief",
  });
});

test("does not invent message IDs, timestamps, ownership or run dates for undated mail", async () => {
  const parsed = await mail("S. Fixture <sender@example.invalid>", { undated: true, noId: true });
  const result = prepareImapMessage(parsed, policy, () => { throw new Error("missing ID is not checked"); });
  expect(result).toMatchObject({ kind: "item", item: { messageId: null, receivedAt: null, accountId: policy.accountId } });
  if (result.kind !== "item") throw new Error("fixture unexpectedly lost its content");
  expect(Object.keys(result.item).sort()).toEqual(["accountId", "messageId", "rawContent", "receivedAt", "sourceName", "sourceType"]);
});
