import { basename, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { userQuery } from "#lib/server/postgres.js";
import { DATA_DIR } from "$app/env/private";
import type { TenantId } from "$pipeline/db/tenant-id";
import { isOwnerAccount } from "$pipeline/db/owner";

// The repo root. `vite dev` runs with cwd = dashboard/ (the tool lives one level up), but a build
// started from the root has cwd = the root, so only step up when the cwd really is dashboard/.
const PROJECT_ROOT = basename(process.cwd()) === "dashboard" ? resolve(process.cwd(), "..") : process.cwd();
// Same directory the root's Context Builder writes (src/config/data-dir.ts): the owner's files sit
// in it, every other account's in `accounts/<id>` beneath it.
const CONTEXT_BUILDER_DIR = resolve(PROJECT_ROOT, DATA_DIR, "context-builder");
const dirFor = (user: TenantId) => isOwnerAccount(user) ? CONTEXT_BUILDER_DIR : resolve(CONTEXT_BUILDER_DIR, "accounts", user);

export interface PhaseProgress {
  total: number;
  processed: number;
  skipped: number;
  done: boolean;
}

export interface CheckpointState {
  runId: string;
  mode: string;
  startedAt: string;
  phases: {
    email: PhaseProgress;
    tasks: PhaseProgress;
    keep: PhaseProgress;
    github: PhaseProgress;
    synthesis: { done: boolean };
    dbSeed: { done: boolean };
  };
  openaiTokensIn: number;
  openaiTokensOut: number;
}

export interface DbRun {
  id: string;
  mode: string;
  status: string;
  started_at: string;
  completed_at: string | null;
  items_indexed: number | null;
}

export interface CbError {
  source: string;
  error: string;
  ts: string;
}

export interface ContextBuilderStatus {
  running: boolean;
  trackedByDashboard: boolean;
  pid: number | null;
  rssMb: number | null;
  dbRun: DbRun | null;
  checkpoint: CheckpointState | null;
  errors: CbError[];
}

/** One child per account: a run is tracked, stopped and refused for the account that started it, never for another. */
const children = new Map<TenantId, ReturnType<typeof Bun.spawn>>();

async function readJsonFile<T>(path: string): Promise<T | null> {
  try {
    const raw = await readFile(path, "utf-8");
    if (!raw.trim() || raw.trim() === "{}") return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function getRssMb(pid: number): Promise<number | null> {
  try {
    const status = await readFile(`/proc/${pid}/status`, "utf-8");
    const match = status.match(/VmRSS:\s*(\d+)\s*kB/);
    return match ? Math.round(Number(match[1]) / 1024) : null;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The run row, process handle and progress files shown are all the account's own. */
export async function getStatus(user: TenantId): Promise<ContextBuilderStatus> {
  const dir = dirFor(user);
  const [dbRunRows, checkpoint, errors] = await Promise.all([
    userQuery(user)<DbRun>`
      SELECT id, mode, status, started_at, completed_at, items_indexed
      FROM public.context_builder_runs WHERE user_id = ${user}
      ORDER BY started_at DESC, id DESC LIMIT 1`,
    readJsonFile<CheckpointState>(resolve(dir, ".checkpoint.json")),
    readJsonFile<CbError[]>(resolve(dir, "errors.json")),
  ]);

  const dbRun = dbRunRows[0] as DbRun | undefined ?? null;
  const trackedPid = children.get(user)?.pid ?? null;
  const alive = trackedPid != null && isAlive(trackedPid);
  const rssMb = alive && trackedPid != null ? await getRssMb(trackedPid) : null;

  return {
    running: dbRun?.status === "running",
    trackedByDashboard: alive,
    pid: alive ? trackedPid : null,
    rssMb,
    dbRun,
    checkpoint,
    errors: errors ?? [],
  };
}

/**
 * Another account's start is refused while its previous run is younger than this. A harvest reads a
 * whole mailbox and costs real model spend, and nothing else caps a reader who presses Start again.
 * The owner is exempt (their own spend); `CONTEXT_BUILDER_MIN_INTERVAL_HOURS` overrides, 0 turns it off.
 */
export function startCooldownHours(): number {
  const hours = Number(process.env.CONTEXT_BUILDER_MIN_INTERVAL_HOURS ?? 24);
  return Number.isFinite(hours) && hours >= 0 ? hours : 24;
}

/** Hours until `user` may start again, or 0. Judged on the newest run of any outcome: a failed one spent money too. */
export function startCooldown(user: TenantId, newest: { started_at: string } | null, now = Date.now()): number {
  if (isOwnerAccount(user) || !newest) return 0;
  const hours = startCooldownHours();
  const ageHours = (now - new Date(newest.started_at).getTime()) / 3_600_000;
  return ageHours < hours ? Math.ceil(hours - ageHours) : 0;
}

/**
 * The child runs for `user`. The account travels in `PIDRA_CONTEXT_BUILDER_USER` and
 * `PIDRA_OWNER_USER_ID` stays what the deployment set: it decides whose credentials are the
 * owner's, so a run for another account must never be handed it.
 */
export function startRun(user: TenantId, mode: "full" | "update" | null): { ok: boolean; error?: string } {
  const existing = children.get(user);
  if (existing && existing.exitCode === null) {
    return { ok: false, error: "A run is already active (started from this dashboard)." };
  }

  const args = ["run", "context-builder/run.ts"];
  if (mode) args.push(`--${mode}`);

  // The log file is opened before the child exists, so its directory has to exist first.
  const dir = dirFor(user);
  mkdirSync(dir, { recursive: true });
  const logPath = resolve(dir, ".dashboard-run.log");
  const child = Bun.spawn({
    cmd: ["bun", ...args],
    cwd: PROJECT_ROOT,
    env: { ...process.env, PIDRA_CONTEXT_BUILDER_USER: user },
    stdout: Bun.file(logPath),
    stderr: Bun.file(logPath),
  });
  child.unref();
  children.set(user, child);
  return { ok: true };
}

export function stopRun(user: TenantId): { ok: boolean; error?: string } {
  const child = children.get(user);
  if (!child || child.exitCode !== null) {
    return { ok: false, error: "No dashboard-tracked run to stop (it may have been started outside the dashboard)." };
  }
  child.kill();
  return { ok: true };
}
