import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parsedSource, sourceCompiler, type Compiler } from './syntax.js';
import { read, templatesDir } from './util.js';
import { stripComments } from './source-scope.js';

/** Koa's middleware, which 0.6.5 wrote without a probe request: its guard works, and `protect` upgrades it. */
const KOA = { now: 'return protection.probeRequest(ctx.req, () => next(), ctx.res);', before: 'return next();' };

/** The Fetch wrapper, which 0.6.5 wrote without passing on the host's own arguments. */
const FETCH = { now: 'fetchGuard()(request, ...rest);', before: 'fetchGuard()(request);' };

/** The lines the last release wrote differently, for a guard that still works as it is: verified, not reported. */
const LAST_RELEASE: Record<string, { now: string; before: string }[]> = {
  'generic-guard.ts': [
    KOA,
    FETCH,
    { now: 'req: { method?: string; url?: string };\n  res: object;', before: 'req: unknown;' },
    { now: 'headers as Record<string, string>, body: body ?? null }', before: 'headers as Record<string, string>, body }' },
  ],
  'generic-guard.js': [KOA, FETCH],
  'generic-guard.cjs': [KOA, FETCH],
  'nuxt-middleware.ts': [{ now: 'body: body ?? null }', before: 'body: body ?? undefined }' }],
};

/** The sources a file written from `template` is compared with. */
export function verifiedSources(template: string): string[] {
  const current = read(join(templatesDir(), template));
  const lines = LAST_RELEASE[template];
  return lines ? [current, lines.reduce((source, { now, before }) => source.replace(now, before), current)] : [current];
}

/**
 * Unknown executable helper code requires manual integration, not an automatic import.
 *
 * The documented reporting opt-outs are the one edit that still matches: they switch reporting off and
 * change nothing about what the guard screens, and AGENT-INSTALL.md names them as the way to do it.
 */
export function matchesGuardTemplate(cwd: string, file: string, template: string): boolean {
  if (!existsSync(join(cwd, file))) return false;
  const ts = sourceCompiler(cwd);
  if (!ts) return false;
  const actual = canonical(ts, file, read(join(cwd, file)));
  return actual !== null && verifiedSources(template).some((source) => canonical(ts, template, source) === actual);
}

/** Whether two pieces of source are the same code, comments and formatting aside. */
export function sameCode(ts: Compiler, file: string, a: string, b: string): boolean {
  // The printer keeps a list a formatter broke over lines, and its trailing comma.
  const plain = (source: string) => canonical(ts, file, source)?.replace(/\s+/g, '').replace(/,(?=[}\])])/g, '');
  const one = plain(a);
  return one !== undefined && one === plain(b);
}

/** Whether the file still loads Connect's guard: a helper or entry someone edited, not one written over. */
export function usesConnect(path: string): boolean {
  return existsSync(path) && stripComments(read(path)).includes('@patchstack/connect/protect');
}

/** `createProtection` options whose `false` only switches a report off. The templates set `reportManifest: false`
 *  themselves, so a guard written from an earlier template without it still matches. */
const REPORTING_OPT_OUTS = new Set(['reportDetections', 'reportFirewallLog', 'reportManifest']);

function isReportingOptOut(ts: Compiler, property: import('typescript').ObjectLiteralElementLike): boolean {
  return ts.isPropertyAssignment(property)
    && ts.isIdentifier(property.name)
    && REPORTING_OPT_OUTS.has(property.name.text)
    && property.initializer.kind === ts.SyntaxKind.FalseKeyword;
}

function canonical(ts: Compiler, file: string, source: string): string | null {
  const tree = parsedSource(ts, file, source);
  if (!tree) return null;
  const normalized = ts.transform(tree, [context => root => {
    const visit: import('typescript').Visitor = node => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'PS_SITE_UUID'
        && node.initializer && ts.isStringLiteral(node.initializer)) {
        return ts.factory.updateVariableDeclaration(node, node.name, node.exclamationToken, node.type,
          ts.factory.createStringLiteral('__PATCHSTACK_SITE_UUID__'));
      }
      if (ts.isStringLiteral(node)) return ts.factory.createStringLiteral(node.text);
      // The rules are loaded as the project needs (`installTemplate`): with an import attribute, or as
      // `import x = require("...")`, both compared as the plain import.
      if (ts.isImportDeclaration(node) && node.attributes) {
        return ts.visitEachChild(ts.factory.updateImportDeclaration(node, node.modifiers, node.importClause, node.moduleSpecifier, undefined), visit, context);
      }
      if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)
        && ts.isStringLiteral(node.moduleReference.expression)) {
        return ts.factory.createImportDeclaration(undefined, ts.factory.createImportClause(false, node.name, undefined),
          ts.factory.createStringLiteral(node.moduleReference.expression.text));
      }
      if (ts.isObjectLiteralExpression(node)) {
        const kept = node.properties.filter((property) => !isReportingOptOut(ts, property));
        const next = kept.length === node.properties.length ? node : ts.factory.updateObjectLiteralExpression(node, kept);
        return ts.visitEachChild(next, visit, context);
      }
      return ts.visitEachChild(node, visit, context);
    };
    return ts.visitEachChild(root, visit, context);
  }]);
  try { return ts.createPrinter({ removeComments: true }).printFile(normalized.transformed[0]!); }
  finally { normalized.dispose(); }
}
