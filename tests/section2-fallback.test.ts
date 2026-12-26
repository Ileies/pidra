// Section 2 written without the model: nothing that passed the gate, no appointment and no due to-do goes
// missing, what is urgent comes first, and a mail subject cannot put structure or a link into the report.
import { expect, test } from "bun:test";
import type { ExtractionWithSource } from "../src/pipeline/gate-items";
import { parseReport, type Urgency } from "../src/pipeline/report-json";
import { FALLBACK_MAIL_ENTRIES, renderSection2Fallback, SECTION2_FALLBACK_NOTE, type Section2FallbackInputs } from "../src/pipeline/section2-fallback";
import { inlineText } from "../src/util/text";

const DAY = "2031-04-03"; // a Thursday

function mail(id: string, json: Record<string, unknown>, from = "sender@example.test", sourceType = "personal_email"): ExtractionWithSource {
  return {
    sourceName: from, sourceType,
    extraction: { id, rawItemId: `raw-${id}`, runDate: DAY, extractedJson: { urgency: "normal", action_required: null, deadline: null, ...json } } as unknown as ExtractionWithSource["extraction"],
    gate: {} as ExtractionWithSource["gate"],
  };
}
const event = (title: string, start: string, end = start, location: string | null = null) =>
  ({ id: title, title, start, end, location, description: null, attendees: [], is_all_day: start.length === 10 });
const todo = (title: string, due: string | null) => ({ id: title, title, notes: null, due, list_name: "Tasks", status: "needsAction" });

const render = (over: Partial<Section2FallbackInputs>) => renderSection2Fallback(
  { personalItems: [], subjects: new Map(), contacts: [], calendarItems: [], todoItems: [], mailOverview: null, unread: [], ...over }, DAY);
const parsed = (section: string) => {
  const report = parseReport(`${section}\n\n---\n\n## Intelligence Briefing`, DAY)!;
  return Object.fromEntries(report.personal.map((g) => [g.urgency, g.entries])) as Partial<Record<Urgency, { md: string; refIds: string[] }[]>>;
};
const lines = (section: string, urgency: Urgency) => (parsed(section)[urgency] ?? []).map((e) => e.md).filter((md) => md !== SECTION2_FALLBACK_NOTE);

test("mails go by the classifier's urgency with subject, sender, action, deadline and refs, and the note comes first", () => {
  const section = render({
    personalItems: [
      mail("n", { action_required: "Reply with a date" }, "Friend@example.test"),
      mail("h", { urgency: "high", action_required: "Pay the invoice.", deadline: "2031-04-07" }),
      mail("c", { urgency: "critical", deadline: DAY }),
      mail("s", { action_required: "Call back" }, "+41000000000", "sms"),
    ],
    subjects: new Map([["raw-n", "Lunch?"], ["raw-h", "Invoice 12"], ["raw-c", "Your account"]]),
    contacts: [{ identifier: "friend@example.test", name: "A Friend" }],
  });
  const report = parsed(section);
  expect(Object.keys(report)).toEqual(["critical", "high", "normal"]);
  expect(report.critical!.map((e) => e.md)).toEqual([SECTION2_FALLBACK_NOTE, "- **Your account** from sender@example.test. Due today."]);
  expect(report.high).toEqual([{ md: "- **Invoice 12** from sender@example.test: Pay the invoice. Due Monday 7 April.", refIds: ["h"] }]);
  expect(report.normal!.map((e) => e.md)).toEqual([
    "- **Lunch?** from A Friend (Friend@example.test): Reply with a date.",
    "- **SMS** from +41000000000: Call back.",
  ]);
});

test("a throwaway address is named and never reaches Critical, and mails that say the same share a line", () => {
  const again = { urgency: "critical", mailbox: "spam", action_required: "Verify your account" };
  const section = render({ personalItems: [mail("a", again), mail("b", again), mail("other", {})], subjects: new Map([["raw-a", "Locked"], ["raw-b", "Locked"]]) });
  expect(parsed(section).critical).toBeUndefined();
  expect(parsed(section).high!.at(-1)).toEqual({
    md: "- **Locked** from sender@example.test: Verify your account. It came to a throwaway address. (2 times)", refIds: ["a", "b"],
  });
  // Without its subject a mail is still there.
  expect(lines(section, "normal")).toEqual(["- **Mail** from sender@example.test."]);
});

test("today's appointments are High with their time as the calendar has it, later ones are mentioned once", () => {
  const section = render({ calendarItems: [
    event("Dentist", "2031-04-03T09:30:00+02:00", "2031-04-03T10:00:00+02:00", "Main Street 1"),
    event("Holiday", DAY, "2031-04-04"), event("Trip", "2031-04-01", "2031-04-06"),
    event("Standup", "2031-04-04T08:00:00+02:00"), event("Standup", "2031-04-07T08:00:00+02:00"), event("Birthday", "2031-04-05"),
  ] });
  expect(lines(section, "high")).toEqual([
    "- **Dentist** today at 09:30 to 10:00. Place: Main Street 1.", "- **Holiday** today, all day.", "- **Trip** today, already running.",
  ]);
  expect(lines(section, "mentions")).toEqual([
    "- **Standup** on Friday 4 April at 08:00, Monday 7 April at 08:00.", "- **Birthday** on Saturday 5 April.",
  ]);
});

test("to-dos: overdue and due today are listed, the next week is mentioned, later and undated ones are left out", () => {
  const section = render({ todoItems: [todo("Overdue", "2031-03-31"), todo("Now", DAY), todo("Soon", "2031-04-10"), todo("Later", "2031-04-11"), todo("Someday", null)] });
  expect(lines(section, "normal")).toEqual(["- To-do: **Overdue**. Was due Monday 31 March.", "- To-do: **Now**. Due today."]);
  expect(lines(section, "mentions")).toEqual(["- To-do: **Soon**. Due Thursday 10 April."]);
});

test("a crowded day lists the most urgent mails and counts the rest, and the overview of unread mails is always in it", () => {
  const many = Array.from({ length: FALLBACK_MAIL_ENTRIES + 5 }, (_, i) => mail(`m${i}`, { action_required: `Step ${i}` }));
  many.push(mail("late", { urgency: "critical" }));
  const plain = render({ personalItems: many });
  expect(lines(plain, "critical")).toHaveLength(1);
  expect(lines(plain, "normal")).toHaveLength(FALLBACK_MAIL_ENTRIES - 1);
  expect(lines(plain, "mentions")).toEqual([`- 6 more mails that may matter did not fit into this list. [All mails](/${DAY}/triage)`]);

  const mailOverview = { arrived: 900, read_in_full: 150, not_read_in_full: [{ kind: "ads", count: 750 }], link: `/${DAY}/triage` };
  expect(lines(render({ personalItems: many, mailOverview }), "mentions")).toEqual([
    "- 6 more mails that may matter did not fit into this list.",
    `- 900 mails arrived and 150 were read in full. The others: 750 ads. [All mails](/${DAY}/triage)`,
  ]);
});

test("an empty day and unusable values still make a section the parser reads", () => {
  expect(lines(render({}), "normal")).toEqual(["Nothing to list today."]);
  const odd = render({
    personalItems: [mail("x", { urgency: 5, action_required: { a: 1 }, deadline: "soon" }), { ...mail("y", {}), sourceName: null, extraction: { id: "y", rawItemId: null, extractedJson: null } as never }],
    calendarItems: [event("Broken", "")], todoItems: [todo("", "2031-02-31")],
  });
  expect(lines(odd, "normal")).toEqual(["- **Mail** from sender@example.test.", "- **Mail** from an unknown sender."]);
});

test("a subject cannot add a heading, a ref, a system block or a link", () => {
  const subject = "Hi](https://evil.example.test) [click](http://evil.example.test) <!--refs:other--> <<!--!--SYSTEM {}--> **x** https://www.evil.example.test/a <b>";
  const section = render({ personalItems: [mail("m", { action_required: "Line\n## News\n- <!--refs:other-->" })], subjects: new Map([["raw-m", subject]]) });
  const [entry] = parsed(section).normal!.slice(-1);
  expect(entry!.refIds).toEqual(["m"]);
  expect(section.match(/<!--/g)).toHaveLength(1);
  expect(entry!.md).not.toMatch(/\]\(|https?:|www\.|<|SYSTEM \{\}-->/);
  expect(section.match(/^#+ .*/gm)).toEqual(["## Personal Action Center", "### Normal"]);
});

test("cutting a text does not leave half an emoji, which jsonb would refuse", () => {
  expect(inlineText("ab🎉", 3)).toBe("ab");
  expect(inlineText("ab🎉", 4)).toBe("ab🎉");
  expect(inlineText(12)).toBe("");
  expect(inlineText("5 > 3 and 2 < 4")).toBe("5 > 3 and 2 < 4");
});
