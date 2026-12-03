#!/usr/bin/env bun
// Reject new ambient tenant table accesses during Phase 1. The checked-in inventory tracks removals.
import { findingKey, scanTenantQueries, scopeRegressions, tableCatalogDifferences } from "./lib/tenant-scope";

const roots = ["src", "skills", "context-builder", "dashboard/src"];
const glob = new Bun.Glob("**/*.ts");
const paths = (await Promise.all(roots.map(async (root) => {
  const found: string[] = [];
  for await (const path of glob.scan({ cwd: root })) if (!path.endsWith(".d.ts")) found.push(root + "/" + path);
  return found;
}))).flat().sort();
const findings = (await Promise.all(paths.map(async (file) => scanTenantQueries(file, await Bun.file(file).text())))).flat();

if (Bun.argv.includes("--print-inventory")) {
  const totals = new Map<string, number>();
  for (const f of findings) {
    const key = findingKey(f);
    totals.set(key, (totals.get(key) ?? 0) + 1);
  }
  for (const [key, count] of [...totals].sort()) console.log(key + "\t" + count);
} else {
  const baseline = await Bun.file(new URL("./tenant-scope-legacy.tsv", import.meta.url)).text();
  const legacy = new Map(baseline.split("\n").filter((line) => line && !line.startsWith("#")).map((line) => {
    const [file, table, access, count] = line.split("\t");
    if (!file || !table || !access || !/^[1-9][0-9]*$/.test(count)) throw new Error("Invalid tenant-scope migration inventory");
    return [[file,table,access].join("\t"), Number(count)];
  }));
  const catalogErrors = tableCatalogDifferences();
  const violations = scopeRegressions(findings, Bun.argv.includes("--require-all-scoped") ? new Map() : legacy);
  if (catalogErrors.length || violations.length) {
    for (const error of catalogErrors) console.error("check-tenant-scope: " + error);
    for (const f of violations) console.error(f.file + ":" + f.line + ": " + f.access + " on " + f.table + " needs explicit checked scope");
    process.exitCode = 1;
  } else console.log("check-tenant-scope: no new ambient queries; " + findings.length + " pre-existing accesses remain to convert before activation");
}
