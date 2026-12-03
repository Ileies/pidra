/**
 * Tunes the question queue's reconcile call without a pipeline run.
 *
 *   bun run scripts/questions-dry-run.ts [--discover [--force]] [--apply]
 *
 * Runs the reconcile for real over the open questions, with no new candidates - one model call,
 * what a quiet morning's Phase 4 costs - and prints what it would do to each: keep, rephrase,
 * merge, or close with the reason. `--discover` first runs question discovery
 * (`src/questions/discover.ts`) and reconciles its candidates too, as Phase 4 does; `--force`
 * runs discovery even while enough context questions are open for it to pause. Stores nothing unless `--apply` is given, in which case the
 * plan is written exactly as Phase 4 would write it (useful once after a migration, or to tidy
 * the queue now rather than tomorrow morning).
 *
 * It reads the database (the queue, notes, contacts, standing rules) and the Context Builder
 * document, so on a machine off the LAN it needs the DB tunnel described in docs/operations.md.
 */

import { utcDay } from "../src/util/time";
import { reconcileQueue } from "../src/questions/reconcile";
import { applyPlan } from "../src/questions/apply-plan";
import { listOpen } from "../src/questions/store";
import { ownerUserId } from "../src/db/owner";
import { discoverQuestions } from "../src/questions/discover";

const apply = process.argv.includes("--apply");
const discover = process.argv.includes("--discover");
const force = process.argv.includes("--force");
const today = utcDay();

const user = ownerUserId();
const open = new Map((await listOpen(user)).map((q) => [q.id, q]));
const discovered = discover ? await discoverQuestions(user, today, { ignorePause: force }) : { candidates: [], unused: [], tokensIn: 0, tokensOut: 0 };
if (discover) {
  console.log(`\nDiscovery: ${discovered.candidates.length} candidate(s), ${discovered.tokensIn} tokens in, ${discovered.tokensOut} out`);
  for (const c of discovered.candidates) console.log(`  "${c.question}"\n    ${c.why}`);
  for (const u of discovered.unused) console.log(`  (over the cap) ${u}`);
}
const { plan, tokensIn, tokensOut } = await reconcileQueue(user, discovered.candidates, today);
const text = (id: string) => `"${open.get(id)?.question ?? id}"`;

console.log(`\n${open.size} open question(s), ${tokensIn} tokens in, ${tokensOut} out\n`);
for (const c of plan.created) console.log(`ASK      "${c.question}"\n`);
for (const a of plan.attaches) console.log(`ATTACH   "${a.candidate.question}"\n  to:     ${text(a.to)}\n`);
for (const d of plan.dropped) console.log(`DROP     "${d.candidate.question}"\n  why:    ${d.reason}\n`);
for (const r of plan.rewrites) console.log(`REPHRASE ${text(r.id)}\n  now:    "${r.question}"\n  why:    ${r.reason}\n`);
for (const m of plan.merges) console.log(`MERGE    ${text(m.id)}\n  into:   ${text(m.into)}\n  why:    ${m.reason}\n`);
for (const r of plan.resolves) console.log(`RESOLVE  ${text(r.id)}\n  why:    ${r.reason}\n`);

const changed = new Set([...plan.rewrites, ...plan.merges, ...plan.resolves].map((x) => x.id));
for (const [id] of open) if (!changed.has(id)) console.log(`KEEP     ${text(id)}`);

if (apply) {
  await applyPlan(user, plan, today);
  console.log("\nApplied.");
} else {
  console.log("\nDry run: nothing stored. Pass --apply to write the plan.");
}

process.exit(0);
