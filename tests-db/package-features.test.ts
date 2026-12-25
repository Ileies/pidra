// What a package changes behind the routes, against real SQL: news and web search, the RSS feeds a run
// polls, the daily cap at the flex price, and who may change a package.
import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { encryptSecret } from "../src/config/crypto";
import { requireTenantId } from "../src/db/tenant-id";
import { makeEvent, setPrivateEnv } from "./fixtures/dashboard";
import { addAccount, BRIDGE_OWNER_ID, superuserSql, useTestDatabase } from "./fixtures/database";

const database = await useTestDatabase();
setPrivateEnv();
const su = superuserSql(database);
const owner = requireTenantId(BRIDGE_OWNER_ID);
const reader = requireTenantId(crypto.randomUUID());
await addAccount(database, reader, "reader@example.test");
await su`update users set role = 'user' where id = ${reader}`;
const { setPackage, loadPackage } = await import("../src/usage/entitlements");
const { PACKAGES } = await import("../src/usage/packages");
const { canSearchWeb, canUseNews } = await import("../src/search/account-key");
const { assertAccountBudget } = await import("../src/usage/account-budget");
const { executeSkill } = await import("../src/skills/execute");
const { skillTools } = await import("../src/ai/chat/tools");
const { runPhase1 } = await import("../src/pipeline/phase1-ingest");
const admin = await import("../dashboard/src/routes/admin/+page.server");
const dashboardPackage = await import("../dashboard/src/lib/server/package");

const storeKey = (user: string) => su`insert into user_settings (user_id, brave_api_key) values (${user}, ${encryptSecret("synthetic-brave-key")})
  on conflict (user_id) do update set brave_api_key = excluded.brave_api_key`;

beforeEach(async () => { await su`truncate user_settings`; });

test("news and web search need the package and the account's key", async () => {
  const can = async () => [await canUseNews(reader), await canSearchWeb(reader)];
  await setPackage(reader, "pro");
  expect(await can()).toEqual([false, false]);
  await storeKey(reader);
  expect(await can()).toEqual([true, true]);
  await setPackage(reader, "news");
  expect(await can()).toEqual([true, false]);
  await setPackage(reader, "mail");
  expect(await can()).toEqual([false, false]);
  await storeKey(owner);
  expect([await canUseNews(owner), await canSearchWeb(owner)]).toEqual([true, true]);
});

test("the assistant is offered web search only with a package that has it, and a call without one is rejected", async () => {
  const offered = async () => (await skillTools(reader, "global")).some((tool) => tool.name === "run_web_search");
  expect(await offered()).toBe(false);
  expect(await executeSkill(reader, "run_web_search", { query: "weather" }, "chat")).toMatchObject({ status: "rejected", message: "web search is not part of this account's package" });
  await setPackage(reader, "pro");
  expect(await offered()).toBe(true);
  // No key is stored, so it gets past the package and stops at the key.
  expect(await executeSkill(reader, "run_web_search", { query: "weather" }, "chat")).toMatchObject({ status: "failed", message: expect.stringContaining("Brave API key") });
});

test("a package without RSS polls no feed and keeps the stored ones", async () => {
  await su`insert into rss_feeds (user_id, source_name, url) values (${reader}, 'Example feed', 'http://127.0.0.1:1/feed.xml')`;
  const quiet = [spyOn(console, "warn"), spyOn(console, "error")].map((spy) => spy.mockImplementation(() => {}));
  await setPackage(reader, "news");
  expect((await runPhase1(reader, "2026-10-05")).failures.map((f) => f.source)).toEqual(["rss:Example feed"]);
  await setPackage(reader, "mail");
  expect((await runPhase1(reader, "2026-10-05")).failures).toEqual([]);
  quiet.forEach((spy) => spy.mockRestore());
  expect((await su`select count(*)::int as n from rss_feeds where user_id = ${reader}`)[0]!.n).toBe(1);
});

test("each package's cap is counted at the flex price of the model", async () => {
  const [{ id: run }] = await su`insert into pipeline_runs (user_id, run_date, status) values (${reader}, '2026-10-05', 'completed') returning id` as unknown as [{ id: string }];
  const spend = (tokensIn: number, tokensOut: number) => su`insert into pipeline_run_steps (user_id, id, run_id, step, started_at, tokens_in, tokens_out)
    values (${reader}, gen_random_uuid(), ${run}, 'x', now(), ${tokensIn}, ${tokensOut})`;
  const allowed = async (id: "mail" | "news" | "pro") => { await setPackage(reader, id); return assertAccountBudget(reader, {}).then(() => true, () => false); };
  // A briefing with news as large as the largest measured one (551k in, 74k out) is 4.6 cents.
  await spend(551_000, 74_000);
  expect([await allowed("mail"), await allowed("news"), await allowed("pro")]).toEqual([true, true, true]);
  await spend(100_000, 0); // 5.1 cents
  expect([await allowed("mail"), await allowed("news"), await allowed("pro")]).toEqual([false, true, true]);
  await spend(2_000_000, 0); // 15.1 cents
  expect([await allowed("mail"), await allowed("news"), await allowed("pro")]).toEqual([false, false, true]);
  await spend(17_000_000, 0); // past a dollar
  expect(await allowed("pro")).toBe(false);
  await setPackage(reader, "news");
  await expect(assertAccountBudget(reader, { OPENAI_MODEL_SYNTHESIS: "some-other-model" })).rejects.toThrow(/no price is known/);
});

describe("changing a package", () => {
  const send = (user: string, fields: Record<string, string>) => {
    const body = new FormData();
    for (const [key, value] of Object.entries(fields)) body.set(key, value);
    return makeEvent({ body, session: { id: "s", user } }) as any;
  };
  const change = admin.actions.package as any;

  test("only an admin can, only to a known package, and never the owner's", async () => {
    await expect(change(send(reader, { email: "reader@example.test", package: "pro" }))).rejects.toMatchObject({ status: 404 });
    expect((await loadPackage(reader)).id).toBe("news");
    expect(await change(send(owner, { email: "reader@example.test", package: "pro" }))).toEqual({ message: "reader@example.test is on Pro now." });
    expect([(await loadPackage(reader)).id, (await dashboardPackage.loadPackage(reader)).id]).toEqual(["pro", "pro"]);
    for (const fields of [{ email: "reader@example.test", package: "owner" }, { email: "reader@example.test" }, { email: "ghost@example.test", package: "pro" }]) {
      expect((await change(send(owner, fields as Record<string, string>))).status, JSON.stringify(fields)).toBe(400);
    }
    const [{ email }] = await su`select email from users where id = ${owner}` as unknown as [{ email: string }];
    expect((await change(send(owner, { email, package: "mail" }))).status).toBe(400);
    expect((await loadPackage(owner)).id).toBe("owner");
  });

  test("an invite can name one, and an unknown one creates no account", async () => {
    expect(await (admin.actions.invite as any)(send(owner, { email: "new@example.test", package: "mail" }))).toMatchObject({ kind: "invite" });
    const listed = (await (admin.load as any)(makeEvent({ method: "GET", session: { id: "s", user: owner } }))).accounts;
    expect(listed.find((a: { email: string }) => a.email === "new@example.test").package).toEqual(PACKAGES.mail);
    expect((await (admin.actions.invite as any)(send(owner, { email: "bad@example.test", package: "gold" }))).status).toBe(400);
    expect((await su`select 1 from users where email = 'bad@example.test'`).length).toBe(0);
  });
});
