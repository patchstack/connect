import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { nextSourceWired, standardNextRouting } from '../protect/install/adapters/next-source.js';
import { hasExport, isFnLike, spanOf } from './ast.js';
import { unwrap } from './library-routes.js';
import { routeFromSegments } from './routes.js';
import { boundIdentifiers, declarationOf, isGlobal } from './scope.js';
import type { SinkContext } from './sinks.js';
import type { Endpoint, TsModule } from './types.js';

export function nextAppRoot(cwd: string, ts: TsModule): string | undefined {
  for (const name of ['next.config.js', 'next.config.mjs', 'next.config.ts', 'next.config.cjs']) {
    const file = join(cwd, name);
    if (!existsSync(file)) continue;
    try {
      if (!standardNextRouting(ts, file, readFileSync(file, 'utf8'), 'app-route')) return undefined;
    } catch {
      return undefined;
    }
  }
  return existsSync(join(cwd, 'app')) ? 'app' : 'src/app';
}

/** One local constant hop preserves evidence without following arbitrary application code. */
function constantValue(expression: any, ts: TsModule): any {
  const value = unwrap(expression, ts);
  const name = declarationOf(value, ts);
  const decl = name?.parent;
  return decl && ts.isVariableDeclaration(decl) && decl.name === name && (decl.parent.flags & ts.NodeFlags.Const) !== 0
    ? unwrap(decl.initializer, ts) : value;
}

export function implicitNextHead(source: any, ctx: SinkContext, root: string, ts: TsModule): Omit<Endpoint, 'file'> | undefined {
  const path = ctx.owner.replace(/\\/g, '/');
  if (!path.startsWith(root + '/') || !/\/route\.(?:js|jsx|ts|tsx)$/.test(path) || source.parseDiagnostics.length) return;
  const folders = path.slice(root.length + 1).split('/').slice(0, -1);
  if (folders.some((part) => part.startsWith('@') || part.startsWith('_') || /^\(\.+\)/.test(part))) return;
  const { route, dynamic } = routeFromSegments(folders.filter((part) => !(part.startsWith('(') && part.endsWith(')'))));

  const gets: { node: any; handler?: any }[] = [];
  for (const stmt of source.statements) {
    if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
      // An export star may supply HEAD even when the route file never names it.
      if (!stmt.exportClause) return;
      if (ts.isNamespaceExport(stmt.exportClause)) {
        if (stmt.exportClause.name.text === 'HEAD') return;
        continue;
      }
      for (const el of stmt.exportClause.elements) {
        if (el.isTypeOnly) continue;
        if (el.name.text === 'HEAD') return;
        if (el.name.text === 'GET' && !stmt.moduleSpecifier) {
          const local = el.propertyName ?? el.name;
          const decl = declarationOf(local, ts)?.parent;
          gets.push({ node: el, handler: decl && ts.isFunctionDeclaration(decl) ? decl : constantValue(local, ts) });
        }
      }
    } else if (hasExport(stmt, ts) && !stmt.modifiers?.some((modifier: any) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
      if (ts.isFunctionDeclaration(stmt) && stmt.body) {
        if (stmt.name?.text === 'HEAD') return;
        if (stmt.name?.text === 'GET') gets.push({ node: stmt, handler: stmt });
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (!decl.initializer) continue;
          for (const name of boundIdentifiers(decl.name, ts)) {
            if (name.text === 'HEAD') return;
            if (name.text === 'GET') {
              gets.push({ node: decl, handler: decl.name === name ? constantValue(decl.initializer, ts) : undefined });
            }
          }
        }
      } else if (stmt.name?.text === 'HEAD') {
        return;
      }
    }
  }
  if (gets.length !== 1) return;
  const { node, handler } = gets[0]!;
  if (!isRouteFunction(handler, ts)) return;
  return {
    name: 'HEAD',
    entryKind: 'framework-route',
    method: 'HEAD',
    route,
    ...(dynamic ? { routeDynamic: true } : {}),
    frameworkRoute: {
      package: 'next', api: 'app-route', operation: 'implicit-head', handlerMethod: 'GET',
      ...(returnsStream(handler, source, ctx, ts) ? { response: 'streaming' } : {}),
    },
    ...spanOf(node),
    inputs: [],
    inputsResolved: false,
    sinks: [],
    flows: [],
  };
}

function isRouteFunction(handler: any, ts: TsModule): boolean {
  return !!handler && (isFnLike(handler, ts) || ts.isFunctionDeclaration(handler)) && !!handler.body;
}

function returnsStream(handler: any, source: any, ctx: SinkContext, ts: TsModule): boolean {
  let trustedWrapper: boolean | undefined;
  const directStreamResponse = (expression: any): boolean => {
    let response = constantValue(expression, ts);
    if (response && ts.isCallExpression(response) && ts.isIdentifier(response.expression)
      && response.expression.text === 'screenPatchstackResponse') {
      const specifier = declarationOf(response.expression, ts)?.parent;
      if (specifier && ts.isImportSpecifier(specifier) && !specifier.propertyName) {
        trustedWrapper ??= isInstalledResponseHelper(specifier, source, ctx, ts);
        if (trustedWrapper) response = constantValue(response.arguments[0], ts);
      }
    }
    if (!response || !ts.isNewExpression(response) || !isGlobal(response.expression, 'Response', ts)) return false;
    const body = constantValue(response.arguments?.[0], ts);
    return !!body && ts.isNewExpression(body) && isGlobal(body.expression, 'ReadableStream', ts);
  };
  if (!ts.isBlock(handler.body)) return directStreamResponse(handler.body);
  let streaming = false;
  const visit = (node: any) => {
    if (streaming || ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    if (ts.isReturnStatement(node)) streaming = directStreamResponse(node.expression);
    else ts.forEachChild(node, visit);
  };
  visit(handler.body);
  return streaming;
}

function isInstalledResponseHelper(specifier: import('typescript').ImportSpecifier, source: any, ctx: SinkContext, ts: TsModule): boolean {
  const imported = specifier.parent.parent.parent;
  if (!ts.isImportDeclaration(imported) || !ts.isStringLiteral(imported.moduleSpecifier)) return false;
  const moduleName = imported.moduleSpecifier.text;
  const file = ctx.graph.resolveLocal(ctx.file, moduleName);
  if (!file || !nextSourceWired(ts, ctx.file, source.text, moduleName, true)) return false;
  try {
    const helper = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    return helper.statements.some((stmt) => ts.isFunctionDeclaration(stmt) && hasExport(stmt, ts)
      && stmt.name?.text === 'screenPatchstackResponse' && stmt.body?.statements.length === 1
      && stmt.body.statements[0]?.getText(helper).replace(/\s+/g, '') ===
        'returnprotection?protection.screenResponse(awaitresponse,request):response;');
  } catch {
    return false;
  }
}
