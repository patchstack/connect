// Source-level reading of Express-style `app.use(...)` calls: giving a body parser its own call when it
// shares one with the handlers it feeds, and recognising middleware that only ever passes a request on.

import type tsType from 'typescript';
import { parsedSource, type Compiler } from './syntax.js';

const PARSER_NAMES = new Set(['json', 'urlencoded', 'text', 'raw']);

/** `express.json(...)`, `bodyParser.urlencoded(...)`, `express.text(...)`, `express.raw(...)`, or a destructured `json(...)`. */
function isBodyParserCall(ts: Compiler, node: tsType.Expression): boolean {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return PARSER_NAMES.has(callee.text);
  return ts.isPropertyAccessExpression(callee) && PARSER_NAMES.has(callee.name.text);
}

/** A mount path written out in the call: only the first argument of `app.use` can be one. */
function isPathLiteral(ts: Compiler, node: tsType.Expression): boolean {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return true;
  if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) return true;
  return ts.isArrayLiteralExpression(node) && node.elements.every((element) => isPathLiteral(ts, element));
}

/**
 * Give the body parser its own `app.use(...)` call when it shares one with the handlers after it.
 *
 * `app.use('/api', express.json(), router)` becomes `app.use('/api', express.json());` followed by
 * `app.use('/api', router);`. Express registers each argument as its own layer in order, so the two calls
 * behave as the one did, and the guard can then be registered between them: after the body is parsed and
 * before a handler runs.
 *
 * Returns the rewritten source, or null when there is nothing it can safely split:
 *
 * - more than one call shares a parser with handlers, so no single position is after every parser and
 *   before every handler;
 * - the first argument is neither a written-out path nor the parser. An identifier or a call there can be
 *   a mount path or a middleware, and the second call needs to know which to repeat.
 */
export function splitParserFromHandlers(ts: Compiler, file: string, source: string, appVar: string): string | null {
  const tree = parsedSource(ts, file, source);
  if (!tree) return null;

  const shared: { statement: tsType.ExpressionStatement; call: tsType.CallExpression; parserAt: number }[] = [];
  const visit = (node: tsType.Node) => {
    if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)) {
      const call = node.expression;
      const callee = call.expression;
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === appVar &&
        callee.name.text === 'use'
      ) {
        const parserAt = call.arguments.findIndex((argument) => isBodyParserCall(ts, argument));
        if (parserAt !== -1 && parserAt < call.arguments.length - 1) shared.push({ statement: node, call, parserAt });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  if (shared.length !== 1) return null;

  const { statement, call, parserAt } = shared[0]!;
  const args = call.arguments;
  if (args.some((argument) => ts.isSpreadElement(argument))) return null;
  const first = args[0]!;
  const mounted = parserAt > 0 && isPathLiteral(ts, first);
  if (parserAt > 0 && !mounted) return null;

  const start = statement.getStart(tree);
  const lineStart = source.lastIndexOf('\n', start - 1) + 1;
  const indent = /^[ \t]*/.exec(source.slice(lineStart, start))![0];
  const calleeText = call.expression.getText(tree);
  const parser = args[parserAt]!;
  const handlers =
    source.slice(parser.end, args[args.length - 1]!.end).replace(/^\s*,\s*/, '') + ')' + source.slice(call.end, statement.end);

  return (
    source.slice(0, parser.end) +
    ');\n' +
    indent +
    `${calleeText}(${mounted ? `${first.getText(tree)}, ` : ''}${handlers}` +
    source.slice(statement.end)
  );
}

// What a middleware may do with the response and still be certain to answer nothing itself.
const RESPONSE_SETUP = new Set([
  'set',
  'setHeader',
  'header',
  'append',
  'removeHeader',
  'getHeader',
  'vary',
  'type',
  'cookie',
  'clearCookie',
  'on',
  'once',
]);

/**
 * Names of functions declared in this file that only prepare a request and pass it on — a
 * `(req, res, next)` function that calls `next` and can be seen never to answer the request itself.
 *
 * Registered above the guard, such a function serves nothing unscreened, where a router in the same
 * position would. Whether an identifier is one or the other cannot be told from the `app.use(name)` line,
 * so it is read from the declaration, and only a declaration that proves it counts: the response is used
 * for headers, cookies, locals and listeners alone, is never handed to other code, and the name is bound
 * exactly once and never reassigned. Also a const made by `express-rate-limit`, which answers only a
 * request over its limit, with a 429 that runs no route. Anything else — an imported function included —
 * is left out.
 */
export function passThroughMiddleware(ts: Compiler, file: string, source: string): Set<string> {
  const tree = parsedSource(ts, file, source);
  const names = new Set<string>();
  if (!tree) return names;

  const bindings = new Map<string, number>();
  const reassigned = new Set<string>();
  const count = (node: tsType.Node) => {
    const name = (node as { name?: tsType.Node }).name;
    const declares =
      ts.isVariableDeclaration(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isParameter(node) ||
      ts.isClassDeclaration(node) ||
      ts.isImportClause(node) ||
      ts.isImportSpecifier(node) ||
      ts.isNamespaceImport(node) ||
      ts.isBindingElement(node);
    if (declares && name && ts.isIdentifier(name)) bindings.set(name.text, (bindings.get(name.text) ?? 0) + 1);
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
      ts.isIdentifier(node.left)
    ) {
      reassigned.add(node.left.text);
    }
    ts.forEachChild(node, count);
  };
  count(tree);

  // A rate limiter answers a request over its limit itself, without running any of the app's routes.
  const limiters = new Set<string>();
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== 'express-rate-limit') continue;
    const clause = statement.importClause;
    if (clause?.name) limiters.add(clause.name.text);
    if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const element of clause.namedBindings.elements) {
        if (['rateLimit', 'default'].includes((element.propertyName ?? element.name).text)) limiters.add(element.name.text);
      }
    }
  }

  for (const statement of tree.statements) {
    if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (ts.isIdentifier(name) && initializer && ts.isCallExpression(initializer) && ts.isIdentifier(initializer.expression)
          && limiters.has(initializer.expression.text) && bindings.get(name.text) === 1 && !reassigned.has(name.text)) names.add(name.text);
      }
    }
    const candidates: [string, tsType.FunctionLikeDeclaration][] = [];
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      candidates.push([statement.name.text, statement]);
    } else if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
      for (const declaration of statement.declarationList.declarations) {
        const value = declaration.initializer;
        if (ts.isIdentifier(declaration.name) && value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value))) {
          candidates.push([declaration.name.text, value]);
        }
      }
    }
    for (const [name, fn] of candidates) {
      if (bindings.get(name) === 1 && !reassigned.has(name) && onlyPassesOn(ts, fn)) names.add(name);
    }
  }

  return names;
}

function onlyPassesOn(ts: Compiler, fn: tsType.FunctionLikeDeclaration): boolean {
  if (fn.asteriskToken || fn.parameters.length !== 3 || !fn.body) return false;
  if (!fn.parameters.every((parameter) => ts.isIdentifier(parameter.name) && !parameter.dotDotDotToken)) return false;
  const [, res, next] = fn.parameters.map((parameter) => (parameter.name as tsType.Identifier).text) as [string, string, string];

  let callsNext = false;
  let safe = true;
  const visit = (node: tsType.Node) => {
    if (!safe) return;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === next) callsNext = true;
    // Other routes to the response than the parameter: `req.res`, the socket under it, `arguments[1]`.
    if (ts.isPropertyAccessExpression(node) && ['res', 'socket', 'connection'].includes(node.name.text)) safe = false;
    if (ts.isElementAccessExpression(node)) safe = false;
    if (ts.isIdentifier(node) && node.text === 'arguments') safe = false;
    if (ts.isIdentifier(node) && node.text === res && !isResponseSetup(ts, node)) safe = false;
    ts.forEachChild(node, visit);
  };
  visit(fn.body);

  return safe && callsNext;
}

/** `res.locals…`, or a header/cookie/listener call made as a statement of its own, so nothing chains from it. */
function isResponseSetup(ts: Compiler, res: tsType.Identifier): boolean {
  const access = res.parent;
  if (ts.isParameter(access)) return true;
  if (!ts.isPropertyAccessExpression(access) || access.expression !== res) return false;
  if (access.name.text === 'locals') return true;
  if (!RESPONSE_SETUP.has(access.name.text)) return false;
  const call = access.parent;

  return ts.isCallExpression(call) && call.expression === access && ts.isExpressionStatement(call.parent);
}
