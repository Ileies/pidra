// Which items of a day count as unread (src/pipeline/unread-store.ts), against real SQL: failed and never read ones of this
// account, with what the report needs to name them, and nothing that was read, muted, someone else's or still to come.
import { expect, test } from "bun:test";
import { requireTenantId } from "../src/db/tenant-id";
import { addAccount, BRIDGE_OWNER_ID, superuserSql, useTestDatabase } from "./fixtures/database";

const DAY = "2031-04-03";
const database = await useTestDatabase();
const su = superuserSql(database);
const { loadUnread } = await import("../src/pipeline/unread-store");
const owner = requireTenantId(BRIDGE_OWNER_ID), other = requireTenantId(crypto.randomUUID());
await addAccount(database, other, "other@example.test");

type Outcome = "none" | "failed" | "read" | "passed";
async function item(sourceType: string, sender: string, raw: string, outcome: Outcome, { user = owner, day = DAY, mailbox = null as string | null } = {}) {
  const [row] = await su`insert into raw_items (user_id, run_date, source_type, source_name, account_id, message_id, raw_content)
    values (${user}, ${day}, ${sourceType}, ${sender}, ${mailbox}, ${crypto.randomUUID()}, ${raw}) returning id`;
  if (outcome === "none") return null;
  const [extraction] = await su`insert into extractions (user_id, raw_item_id, run_date, ai_failed, gate_passed)
    values (${user}, ${row.id}, ${day}, ${outcome === "failed"}, ${outcome === "passed"}) returning id`;
  return extraction.id as string;
}

test("failed and never read items are named by sender and title, and nothing else is", async () => {
  await su`insert into email_accounts (user_id, label, host, account_user, password, kind) values (${owner}, 'Bin', 'imap.example.test', 'bin', 'x', 'spam')`;
  await su`insert into source_quality (user_id, source_name, is_active) values (${owner}, 'Muted Weekly', false), (${other}, 'Example Weekly', false)`;
  await item("personal_email", "tax@example.test", "Subject: Earlier\n\nx", "passed", { day: "2031-03-01" });
  await item("personal_email", "tax@example.test", "Subject: Of yesterday\n\nx", "failed", { day: "2031-04-02" });
  const failed = await item("personal_email", "Tax@example.test", "Subject: Notice\nFrom: Tax <tax@example.test>\n\nSubject: not this one", "failed", { mailbox: "main" });
  await item("personal_email", "shop@example.test", "Subject: Offer\nFrom: Shop\n\nx", "none", { mailbox: "bin" });
  await item("personal_email", "read@example.test", "Subject: Read\n\nx", "read");
  await item("newsletter", "Example Weekly", "Title: Issue 12\nSource: Example Weekly\nLink: https://example.test/12\n\nLong text", "none");
  await item("newsletter", "Muted Weekly", "Title: Issue 1\n\nx", "none");
  const sms = await item("sms", "+41000000000", "To: +41111111111\nFrom: +41000000000\n\nRunning late", "failed");
  await item("sms", "+41000000000", "From: +41000000000\n\nArrived during the run", "none");
  await item("todo", "Google Tasks", "{}", "none");
  await item("personal_email", "x@example.test", "Subject: Not yours\n\nx", "failed", { user: other });

  const unread = await loadUnread(owner, DAY, [{ identifier: "+41000000000", name: "A Friend" }]);
  const plain = { receivedAt: null, contactName: null, known: false, throwaway: false, extractionId: null };
  expect(unread.sort((a, b) => a.sender!.localeCompare(b.sender!, "en"))).toEqual([
    { ...plain, sourceType: "sms", sender: "+41000000000", title: "Running late", extractionId: sms, contactName: "A Friend", known: true },
    { ...plain, sourceType: "newsletter", sender: "Example Weekly", title: "Issue 12" },
    { ...plain, sourceType: "personal_email", sender: "shop@example.test", title: "Offer", throwaway: true },
    { ...plain, sourceType: "personal_email", sender: "Tax@example.test", title: "Notice", extractionId: failed, known: true },
  ]);
  expect(await loadUnread(owner, "2031-05-01", [])).toEqual([]);
});
