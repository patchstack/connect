// Source-level reading of Express-style `app.use(...)` calls: giving a body parser its own call when it
// shares one with the handlers it feeds.

import type tsType from 'typescript';
import { parsedSource, type Compiler } from './syntax.js';

const PARSER_NAMES = new Set(['json', 'urlencoded']);

/** `express.json(...)`, `bodyParser.urlencoded(...)`, or a destructured `json(...)`. */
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
