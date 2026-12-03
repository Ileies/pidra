// Static scope inventory for the two runtime database stacks. RLS, not this parser, is the boundary.
import { resolve } from "node:path";
import { getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import * as schema from "../../src/db/schema";
import { CURRENT_PLATFORM_TABLES, IDENTITY_TABLES, LEGACY_TENANT_TABLES, SCOPED_TENANT_TABLES } from "../../src/db/tenant-catalog";
import type TS from "../../dashboard/node_modules/typescript";

// Root's native tsc only provides the compiler CLI; the dashboard uses the JS API as well.
const ts: typeof TS = (await import(Bun.resolveSync("typescript", resolve(import.meta.dir, "../../dashboard")))).default;

const protectedNames = new Set<string>([...IDENTITY_TABLES, ...LEGACY_TENANT_TABLES, ...SCOPED_TENANT_TABLES]);
const exportedTables = Object.entries(schema).flatMap(([symbol, value]) => is(value, PgTable)
  ? [[symbol, getTableName(value)] as const]
  : []);
const canonicalSymbols = new Map(exportedTables.filter(([, name]) => protectedNames.has(name)));

export function tableCatalogDifferences(): string[] {
  const subsystems: string[] = [...protectedNames, ...CURRENT_PLATFORM_TABLES];
  const actual = new Set<string>(exportedTables.map(([, k]) => k));
  return [
    ...subsystems.filter((k) => !actual.has(k)).map((k) => "stale disposition for " + k),
    ...[...actual].filter((k) => !subsystems.includes(k)).map((k) => "missing disposition for " + k),
  ].sort();
}

export interface ScopeFinding {
  file: string;
  line: number;
  table: string;
  access: string;
}

const accessMethods = new Set(["from", "innerJoin", "leftJoin", "rightJoin", "fullJoin", "crossJoin", "insert", "update", "delete"]);
const sqlName = /\b(from|join|update|into|truncate|table)\s+(?:(?:"public"|public)\s*\.\s*)?"?([a-z][a-z0-9_]+)"?\b/gi;

function firstReceiver(expr: TS.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isCallExpression(expr) || ts.isPropertyAccessExpression(expr) || ts.isParenthesizedExpression(expr)) {
    return firstReceiver(expr.expression);
  }
  return null;
}

function isScopedReceiver(node: TS.Node, receiver: string | null, adapters: Set<string>) {
  if (!receiver) return false;
  for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
    if (!ts.isArrowFunction(ancestor) && !ts.isFunctionExpression(ancestor)) continue;
    const parameter = ancestor.parameters[0]?.name;
    if (!parameter || !ts.isIdentifier(parameter) || parameter.text !== receiver) continue;
    const parent = ancestor.parent;
    return ts.isCallExpression(parent) && parent.arguments[1] === ancestor
      && ts.isIdentifier(parent.expression) && adapters.has(parent.expression.text);
  }
  return false;
}

function tableOf(node: TS.Expression | undefined, names: Map<string, string>) {
  if (node && ts.isIdentifier(node)) return names.get(node.text);
  if (node && ts.isPropertyAccessExpression(node)) return names.get(node.name.text);
  return undefined;
}

function appendLiteral(node: TS.TemplateLiteral | TS.StringLiteralLike): string {
  if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node)) return node.text;
  return node.head.text + node.templateSpans.map((part) => "__parameter__" + part.literal.text).join("");
}

export function scanTenantQueries(file: string, text: string): ScopeFinding[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const localSymbols = new Map(canonicalSymbols);
  const adapters = new Set<string>();
  const tags = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
      || !statement.importClause?.namedBindings || !ts.isNamedImports(statement.importClause.namedBindings)) continue;
    const module = statement.moduleSpecifier.text;
    for (const el of statement.importClause.namedBindings.elements) {
      const symbol = el.propertyName?.text ?? el.name.text;
      if (/(?:^|\/)db(?:\/|$)/.test(module)) {
        const table = canonicalSymbols.get(symbol);
        if (table) localSymbols.set(el.name.text, table);
      }
      if (/(?:\/db\/tenant|^\.\/tenant)$/.test(module) && symbol === "withPipelineUser") adapters.add(el.name.text);
      if (/(?:^|\/)postgres(?:\.js)?$/.test(module) && (symbol === "userQuery" || symbol === "serializableUserQuery")) tags.add(el.name.text);
    }
  }

  const findings: ScopeFinding[] = [];
  const found = (node: TS.Node, table: string, access: string) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    findings.push({ file, line: line + 1, table, access });
  };
  const raw = (node: TS.Node, content: string) => {
    for (const [, access, identifier] of content.matchAll(sqlName)) {
      const table = identifier.toLowerCase();
      if (protectedNames.has(table)) found(node, table, "sql:" + access.toLowerCase());
    }
  };

  function visit(node: TS.Node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { name, expression } = node.expression;
      const receiver = firstReceiver(expression);
      if (accessMethods.has(name.text)) {
        const table = tableOf(node.arguments[0], localSymbols);
        if (table && !isScopedReceiver(node, receiver, adapters)) found(node, table, "drizzle:" + name.text);
      } else if (["findFirst", "findMany"].includes(name.text) && ts.isPropertyAccessExpression(expression)
        && ts.isPropertyAccessExpression(expression.expression) && expression.expression.name.text === "query") {
        const table = localSymbols.get(expression.name.text);
        if (table && !isScopedReceiver(node, receiver, adapters)) found(node, table, "drizzle:relational");
      } else if (name.text === "unsafe" && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])
        && !isScopedReceiver(node, receiver, adapters)) {
        raw(node, node.arguments[0].text);
      }
    }
    if (ts.isTaggedTemplateExpression(node)) {
      const isDashboard = ts.isCallExpression(node.tag) && ts.isIdentifier(node.tag.expression) && tags.has(node.tag.expression.text);
      const parent = node.parent;
      const exec = ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) && parent.expression.name.text === "execute"
        ? firstReceiver(parent.expression.expression) : null;
      const isScoped = isScopedReceiver(node, exec ?? firstReceiver(node.tag), adapters);
      if (!isDashboard && !isScoped) raw(node, appendLiteral(node.template));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return findings;
}

export const findingKey = (f: ScopeFinding) => [f.file,f.table,f.access].join("\t");

/** Queries can be removed or scoped; new queries cannot be added to the legacy inventory silently. */
export function scopeRegressions(findings: ScopeFinding[], legacy: Map<string, number>) {
  const seen = new Map<string, number>();
  return findings.filter((f) => {
    const key = findingKey(f);
    const k = (seen.get(key) ?? 0) + 1;
    seen.set(key, k);
    return k > (legacy.get(key) ?? 0);
  });
}
