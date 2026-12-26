// The scheduled jobs' account loop and the per-account daily allowance against real SQL: which
// accounts a job covers, one failing account not stopping the rest and getting a second try, and that the
// allowance covers what a reader starts but never a briefing (the owner never is capped).
import { afterEach, describe, expect, test } from "bun:test";
import { setPrivateEnv } from "./fixtures/dashboard";
import { BRIDGE_OWNER_ID, superuserSql, useTestDatabase } from "./fixtures/database";
import { requireTenantId } from "../src/db/tenant-id";

const database = await useTestDatabase();
setPrivateEnv();
const su = superuserSql(database);
const owner = requireTenantId(BRIDGE_OWNER_ID);
const loop = await import("../src/pipeline/account-loop");
const budget = await import("../src/usage/account-budget");
const tracking = await import("../context-builder/run-tracking");
const dirs = await import("../src/config/data-dir");
const dashboard = await import("../dashboard/src/lib/server/contextBuilder");
const { setPackage } = await import("../src/usage/entitlements");
const { BudgetExceeded } = budget;

const newUser = async (email: string, status = "active"): Promise<ReturnType<typeof requireTenantId>> => {
  const id = requireTenantId(crypto.randomUUID());
  await su`insert into users (id, email, email_verified_at, status) values (${id}, ${email}, now(), ${status})`;
  return id;
};
const passkey = (user: string) =>
  su`insert into auth_credentials (user_id, credential_id, rp_id, public_key) values (${user}, ${`cred-${user}`}, 'example.test', 'pk')`;
const stepToday = async (user: string, run: string, tokensIn: number, tokensOut: number, searchCalls: number, daysAgo = 0) =>
  su`insert into pipeline_run_steps (user_id, id, run_id, step, started_at, tokens_in, tokens_out, search_calls)
     values (${user}, gen_random_uuid(), ${run}, 'x', now() - make_interval(days => ${daysAgo}), ${tokensIn}, ${tokensOut}, ${searchCalls})`;
const runFor = async (user: string) =>
  (await su`insert into pipeline_runs (user_id, run_date, status) values (${user}, '2026-10-05', 'completed') returning id`)[0]!.id as string;

afterEach(() => { budget.resetRequestSpend(); });

describe("which accounts a job covers", () => {
  test("active accounts that have joined, the owner first even without a passkey, and nobody suspended or only invited", async () => {
    const joined = await newUser("joined@example.test");
    await passkey(joined);
    const invited = await newUser("invited@example.test");
    const suspended = await newUser("suspended@example.test", "suspended");
    await passkey(suspended);

    const covered = await loop.listJobAccounts();
    expect(covered[0]).toBe(owner);
    expect(covered).toContain(joined);
    expect(covered).not.toContain(invited);
    expect(covered).not.toContain(suspended);
  });

  test("a stored mailbox that is switched on is what makes a non-owner account harvestable", async () => {
    const reader = await newUser("mailbox@example.test");
    expect(await loop.hasEmailAccount(reader)).toBe(false);
    await su`insert into email_accounts (user_id, label, host, account_user, password) values (${reader}, 'Main', 'imap.example.test', 'reader', 'ciphertext')`;
    expect(await loop.hasEmailAccount(reader)).toBe(true);
    await su`update email_accounts set disabled_at = now() where user_id = ${reader}`;
    expect(await loop.hasEmailAccount(reader)).toBe(false);
  });

  test("an account is a first build until one harvest has completed", async () => {
    const reader = await newUser("harvest@example.test");
    expect(await tracking.hasCompletedRun(reader)).toBe(false);
    await su`insert into context_builder_runs (user_id, mode, status) values (${reader}, 'full', 'failed')`;
    expect(await tracking.hasCompletedRun(reader)).toBe(false);
    await su`insert into context_builder_runs (user_id, mode, status) values (${reader}, 'full', 'completed')`;
    expect(await tracking.hasCompletedRun(reader)).toBe(true);
  });
});

describe("forEachAccount", () => {
  const [a, b, c] = Array.from({ length: 3 }, () => requireTenantId(crypto.randomUUID())) as [typeof owner, typeof owner, typeof owner];

  test("one account failing does not stop the others, and it is named", async () => {
    const seen: string[] = [];
    const result = await loop.forEachAccount("test", [a, b, c], async (user) => {
      seen.push(user);
      if (user === a) throw new Error("boom with private text");
    });
    expect(seen).toEqual([a, b, c]);
    expect(result).toEqual({ ran: 2, failed: [a] });
  });

  test("a failed briefing is tried once more after everyone else, and only the second failure counts", async () => {
    const tries: ([string, boolean] | "between")[] = [];
    const between = async () => { tries.push("between"); };
    const failed = await loop.forEachAccountTwice("test", [a, b, c], async (user, lastTry) => {
      tries.push([user, lastTry]);
      if (user === a || (user === b && !lastTry)) throw new Error("timeout");
    }, between);
    expect(tries).toEqual([[a, false], [b, false], [c, false], "between", [a, true], [b, true]]);
    expect(failed).toEqual([a]);
    expect(await loop.forEachAccountTwice("test", [c], async () => {}, between)).toEqual([]);
    expect(tries).toHaveLength(6);
  });
});

describe("the daily allowance", () => {
  /** A reader on Pro, whose cap is the $1 these tests count against. */
  const proUser = async (email: string) => { const user = await newUser(email); await setPackage(user, "pro"); return user; };
  const limits = { AI_COST_PER_MTOK_IN: "1", AI_COST_PER_MTOK_OUT: "2" };

  test("the owner is never capped, whatever the ledger says", async () => {
    for (let i = 0; i < 2; i++) {
      expect(await budget.withAccountBudget(owner, async () => { budget.chargeModelUsage(1e9, 1e9); budget.assertModelBudget(); return "ran"; }, limits)).toBe("ran");
    }
  });

  test("what a briefing cost never touches it, however much that was", async () => {
    const reader = await proUser("briefed@example.test");
    await stepToday(reader, await runFor(reader), 100_000_000, 100_000_000, 500);
    await budget.assertAccountBudget(reader, limits);
    expect(await budget.withAccountBudget(reader, async () => "ran", limits)).toBe("ran");
  });

  test("model spend is priced from the per-million rates, stops the next call and is remembered for the day", async () => {
    const reader = await proUser("spender@example.test");
    await budget.withAccountBudget(reader, async () => {
      budget.chargeModelUsage(300_000, 100_000); // $0.50
      budget.assertModelBudget();
      budget.chargeModelUsage(400_000, 100_000); // $0.60 more
      expect(() => budget.assertModelBudget()).toThrow(BudgetExceeded);
    }, limits);
    await expect(budget.withAccountBudget(reader, async () => "never", limits)).rejects.toThrow(/model budget/);
  });

  test("spoken chapters count from the speech ledger: a new one is refused once the day is spent, a cached one still plays", async () => {
    const reader = await proUser("listener@example.test");
    const day = "2026-10-06";
    const report = { version: 2, date: day, personal: [{ urgency: "high", entries: [{ md: "First chapter.", refIds: [] }] }], news: [{ group: "News", entries: [{ md: "Second chapter.", refIds: [] }] }], intel: [], alsoNoted: [] };
    await su`insert into daily_reports (user_id, report_date, report_json) values (${reader}, ${day}, ${JSON.stringify(report)}::text::jsonb)`;
    let spoken = 0;
    const { createAudioStore } = await import("../src/audio/store");
    const audio = createAudioStore({ model: "fictional", voice: "fictional", speak: async () => { spoken++; return Buffer.alloc(16_000); } });
    const chapters = (await audio.audioManifest(reader, day)).chapters;
    expect(chapters.length).toBeGreaterThanOrEqual(2);

    const saved = Object.fromEntries(Object.keys(limits).map((key) => [key, process.env[key]]));
    Object.assign(process.env, limits);
    try {
      await audio.chapterAudio(reader, day, chapters[0]!.key);
      expect(spoken).toBe(1);
      await su`update audio_provider_attempts set estimated_cost_usd = 1 where user_id = ${reader}`;
      await expect(audio.chapterAudio(reader, day, chapters[1]!.key)).rejects.toThrow(BudgetExceeded);
      await audio.chapterAudio(reader, day, chapters[0]!.key);
      expect(spoken).toBe(1);
      await expect(budget.assertAccountBudget(reader)).rejects.toThrow(/model budget/);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("outside withAccountBudget nothing is charged or refused", () => {
    expect(() => { budget.assertModelBudget(); budget.chargeModelUsage(1e9, 1e9); }).not.toThrow();
  });

  test("half a price fails closed instead of running uncapped", async () => {
    const reader = await newUser("unpriced@example.test");
    await expect(budget.assertAccountBudget(reader, { AI_COST_PER_MTOK_IN: "1" })).rejects.toThrow(/AI_COST_PER_MTOK/);
  });
});

describe("Context Builder per account", () => {
  test("the owner keeps the original directory, everyone else gets their own", () => {
    const reader = requireTenantId(crypto.randomUUID());
    expect(dirs.contextBuilderDirFor(owner)).toBe(dirs.CONTEXT_BUILDER_DIR);
    expect(dirs.contextBuilderDirFor(reader)).toBe(`${dirs.CONTEXT_BUILDER_DIR}/accounts/${reader}`);
    expect(dirs.contextBuilderDirFor(requireTenantId(crypto.randomUUID()))).not.toBe(dirs.contextBuilderDirFor(reader));
  });

  test("another account may start again only once its last run is older than the cooldown; the owner always may", () => {
    const reader = requireTenantId(crypto.randomUUID());
    const now = Date.parse("2026-12-09T12:00:00Z");
    const startedAgo = (hours: number) => ({ started_at: new Date(now - hours * 3_600_000).toISOString() });
    expect(dashboard.startCooldown(reader, null, now)).toBe(0);
    expect(dashboard.startCooldown(reader, startedAgo(2), now)).toBe(22);
    expect(dashboard.startCooldown(reader, startedAgo(24.5), now)).toBe(0);
    expect(dashboard.startCooldown(owner, startedAgo(1), now)).toBe(0);
  });

  test("a run is tracked, stopped and refused per account, and the child is told the account without being made the owner", async () => {
    const spawned: { env: Record<string, string | undefined> }[] = [];
    const real = Bun.spawn;
    (Bun as any).spawn = (opts: { env: Record<string, string | undefined> }) => {
      spawned.push(opts);
      return { pid: process.pid, exitCode: null, unref() {}, kill() { this.exitCode = 143; } };
    };
    try {
      const a = requireTenantId(crypto.randomUUID());
      const b = requireTenantId(crypto.randomUUID());
      expect(dashboard.startRun(a, null)).toEqual({ ok: true });
      expect(dashboard.startRun(a, null).ok).toBe(false);
      expect(dashboard.startRun(b, "full")).toEqual({ ok: true });
      expect(spawned.map((s) => s.env.PIDRA_CONTEXT_BUILDER_USER)).toEqual([a, b]);
      expect(spawned.every((s) => s.env.PIDRA_OWNER_USER_ID === process.env.PIDRA_OWNER_USER_ID)).toBe(true);

      expect(dashboard.stopRun(a)).toEqual({ ok: true });
      expect(dashboard.stopRun(a).ok).toBe(false);
      expect(dashboard.stopRun(requireTenantId(crypto.randomUUID())).ok).toBe(false);
      expect((await dashboard.getStatus(b)).trackedByDashboard).toBe(true);
    } finally {
      (Bun as any).spawn = real;
    }
  });
});

describe("the job entry", () => {
  test("a job runs for every covered account and exits 0, naming no address in its log", async () => {
    const joined = await newUser("entry@example.test");
    await passkey(joined);
    const child = Bun.spawn(["bun", "run", "src/job.ts", "prune"], {
      cwd: `${import.meta.dir}/..`, env: process.env, stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, err }).toEqual({ code: 0, err: expect.not.stringContaining("Error") });
    const covered = (await loop.listJobAccounts()).length;
    expect(covered).toBeGreaterThanOrEqual(2);
    expect(out).toContain(`[job] prune: ${covered} ran, 0 failed of ${covered} accounts`);
    expect(out).not.toContain("@example.test");
  });

  test("an unknown job name is a usage error", async () => {
    const child = Bun.spawn(["bun", "run", "src/job.ts", "nope"], { cwd: `${import.meta.dir}/..`, env: process.env, stdout: "pipe", stderr: "pipe" });
    expect(await child.exited).toBe(2);
  });
});
