// The inventory ratchet recognizes the actual two scoped adapters, not callback indentation or names.
import { expect, test } from "bun:test";
import { findingKey, scanTenantQueries, scopeRegressions, tableCatalogDifferences } from "../scripts/lib/tenant-scope";

const file = "src/example.ts";
const tag = String.fromCharCode(96);
const source = (...lines: string[]) => lines.join("\n").replaceAll("TAG", tag);

test("Drizzle ambient calls survive nesting and alias resolution", () => {
  const script = source(
    'import { pipelineRuns as runs, dailyReports, db } from "../db";',
    'import { withPipelineUser as perform } from "../db/tenant";',
    'const read = perform(id, (tx) => tx.select().from(runs));',
    'const broken = perform(id, (tx) => db.select().from(runs));',
    'const related = db.query.dailyReports.findMany();',
    'const cross = db.select().from(runs).leftJoin(dailyReports, undefined);',
  );
  expect(scanTenantQueries(file, script).map(({ table, access, line }) => [table, access, line])).toEqual([
    ["pipeline_runs", "drizzle:from", 4], ["daily_reports", "drizzle:relational", 5],
    ["daily_reports", "drizzle:leftJoin", 6], ["pipeline_runs", "drizzle:from", 6],
  ]);
});

test("dashboard parameterized tag and pipeline SQL recognize scope; ambient SQL is rejected", () => {
  const script = source(
    'import { userQuery as read, sql } from "#lib/server/postgres.js";',
    'import { withPipelineUser } from "../db/tenant";',
    'const one = read(checked)TAG select * from notes where user_id = \${checked} TAG;',
    'const ambient = sql()TAG SELECT * FROM "public"."notes" TAG;',
    'const sneaky = withPipelineUser(checked, (tx) => db.execute(sqlTAG SELECT * FROM daily_reports TAG));',
    'const scoped = withPipelineUser(checked, (tx) => tx.execute(sqlTAG SELECT * FROM daily_reports TAG));',
  );
  expect(scanTenantQueries(file, script).map(({ table }) => table)).toEqual(["notes", "daily_reports"]);
});

test("legacy allowances cannot be reused for a different file/table or an additional query", () => {
  const one = source('sqlTAG select id from chats join chat_messages m on true TAG;');
  const many = [one, one, source('sqlTAG select id from notes TAG;')].join("\n");
  const [legacy] = scanTenantQueries(file, one);
  const allow = new Map([[findingKey(legacy), 1]]);
  expect(scopeRegressions(scanTenantQueries(file, many), allow).map(({ line }) => line)).toEqual([2, 3]);
  expect(scopeRegressions(scanTenantQueries(file, many), new Map())).toHaveLength(3);
  expect(tableCatalogDifferences()).toEqual([]);
});
