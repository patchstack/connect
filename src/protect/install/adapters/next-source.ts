import type tsType from 'typescript';
import { sourceCompiler } from '../syntax.js';

type Compiler = typeof tsType;
type Edit = { start: number; end: number; text: string };
export const NEXT_MARKER = '// #region patchstack-next-composed';
export const ROUTE_MARKER = '// #region patchstack-next-route';
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/** Use the application's parser without executing its source or configuration. */
export function nextCompiler(cwd: string): Compiler | null {
  return sourceCompiler(cwd);
}

function parse(ts: Compiler, file: string, source: string) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  return (sf as typeof sf & { parseDiagnostics: unknown[] }).parseDiagnostics.length ? null : sf;
}

function exported(ts: Compiler, node: tsType.Node): boolean {
  return ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
}

/** Edits at one position land in the order they were pushed. */
function apply(source: string, edits: Edit[]): string {
  const ordered = edits.map((edit, index) => ({ edit, index })).sort((a, b) => b.edit.start - a.edit.start || b.index - a.index);
  for (const { edit } of ordered) {
    source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
  }
  return source;
}

function handlers(ts: Compiler, sf: tsType.SourceFile, names: Set<string>) {
  const out: Array<tsType.FunctionDeclaration | tsType.ArrowFunction | tsType.FunctionExpression> = [];
  for (const s of sf.statements) {
    if (!exported(ts, s)) continue;
    if (ts.isFunctionDeclaration(s) && s.name && names.has(s.name.text)) out.push(s);
    if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && names.has(d.name.text) && d.initializer
            && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) out.push(d.initializer);
      }
    }
  }
  return out;
}

function methodExportCount(ts: Compiler, sf: tsType.SourceFile): number {
  return sf.statements.filter(s => exported(ts, s)).flatMap(s => {
    if (ts.isFunctionDeclaration(s)) return s.name ? [s.name.text] : [];
    if (ts.isVariableStatement(s)) return s.declarationList.declarations.map(d => d.name.getText(sf));
    return [];
  }).filter(n => METHODS.has(n)).length;
}

/** A config that cannot alter URL normalization, established without running it. */
const OPENNEXT = '@opennextjs/cloudflare';
const OPENNEXT_DEV = 'initOpenNextCloudflareForDev';

function openNextDevHook(ts: Compiler, s: tsType.Statement): boolean {
  if (ts.isImportDeclaration(s)) {
    const bindings = s.importClause?.namedBindings;
    return ts.isStringLiteral(s.moduleSpecifier) && s.moduleSpecifier.text === OPENNEXT && !s.importClause?.name
      && !!bindings && ts.isNamedImports(bindings) && bindings.elements.every(e => (e.propertyName ?? e.name).text === OPENNEXT_DEV);
  }
  if (!ts.isExpressionStatement(s)) return false;
  let call = s.expression;
  if (ts.isAwaitExpression(call) || ts.isVoidExpression(call)) call = call.expression;
  if (!ts.isCallExpression(call)) return false;
  // initOpenNextCloudflareForDev(...)
  if (ts.isIdentifier(call.expression)) return call.expression.text === OPENNEXT_DEV;
  // import('@opennextjs/cloudflare').then(m => m.initOpenNextCloudflareForDev(...))
  if (!ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== 'then' || call.arguments.length !== 1) return false;
  const imported = call.expression.expression;
  if (!ts.isCallExpression(imported) || imported.expression.kind !== ts.SyntaxKind.ImportKeyword
      || imported.arguments.length !== 1 || !ts.isStringLiteral(imported.arguments[0]!) || imported.arguments[0].text !== OPENNEXT) return false;
  const then = call.arguments[0]!;
  if (!ts.isArrowFunction(then) || then.parameters.length !== 1 || !ts.isIdentifier(then.parameters[0]!.name)) return false;
  const param = then.parameters[0]!.name.text;
  const body = ts.isBlock(then.body) ? undefined : then.body;
  return !!body && ts.isCallExpression(body) && ts.isPropertyAccessExpression(body.expression)
    && ts.isIdentifier(body.expression.expression) && body.expression.expression.text === param && body.expression.name.text === OPENNEXT_DEV;
}

export function standardNextRouting(ts: Compiler, file: string, source: string): boolean {
  const sf = parse(ts, file, source);
  if (!sf) return false;
  const objects = new Map<string, tsType.Expression>();
  let target: tsType.Expression | undefined;
  // The dormant-probe wrapper the installer adds keeps every key of the config it is given, routing included.
  let probesWrapper = false;
  for (const s of sf.statements) {
    if (ts.isImportDeclaration(s) && s.importClause?.isTypeOnly) continue;
    if (ts.isImportDeclaration(s) && probesWrapperImport(ts, s)) {
      probesWrapper = true;
      continue;
    }
    // OpenNext's dev hook (`initOpenNextCloudflareForDev()`, imported or through `import()`) sets up local
    // bindings for `next dev` and leaves the config as it is.
    if (openNextDevHook(ts, s)) continue;
    if (ts.isVariableStatement(s) && (s.declarationList.flags & ts.NodeFlags.Const)) {
      for (const d of s.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) return false;
        objects.set(d.name.text, d.initializer);
      }
    } else if (ts.isExportAssignment(s) && !s.isExportEquals && !target) target = s.expression;
    else return false;
  }
  const unwrap = (expr: tsType.Expression): tsType.Expression => {
    while (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isParenthesizedExpression(expr)) expr = expr.expression;
    return expr;
  };
  if (!target) return false;
  target = unwrap(target);
  if (probesWrapper && ts.isCallExpression(target) && ts.isIdentifier(target.expression)
      && target.expression.text === PROBES_WRAPPER && target.arguments.length === 1) target = unwrap(target.arguments[0]!);
  if (ts.isIdentifier(target)) target = objects.get(target.text);
  if (!target) return false;
  target = unwrap(target);
  if (!ts.isObjectLiteralExpression(target)) return false;
  const literal = (node: tsType.Expression): boolean => {
    const expr = unwrap(node);
    if (ts.isStringLiteral(expr) || ts.isNumericLiteral(expr)
        || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(expr.kind)) return true;
    if (ts.isArrayLiteralExpression(expr)) return expr.elements.every(literal);
    if (ts.isObjectLiteralExpression(expr)) return expr.properties.every(p => ts.isPropertyAssignment(p)
      && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && literal(p.initializer));
    return false;
  };
  if (!literal(target) || ![...objects.values()].every(literal)) return false;
  return target.properties.every(p => p.name && !ROUTING_KEYS.includes(
    ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : '',
  ));
}

/** The config options that change the paths middleware sees, which a guard's catch-all matcher relies on. */
export const ROUTING_KEYS = ['basePath', 'i18n', 'skipMiddlewareUrlNormalize', 'skipProxyUrlNormalize', 'pageExtensions', '__proto__'];

/**
 * A routing option the config names anywhere in its own source (a key of any object, or a property it
 * sets), read without running it; null where it names none or does not parse. What a config takes from
 * another module or a plugin adds is not seen here.
 */
export function nextRoutingKey(ts: Compiler, file: string, source: string): string | null {
  const sf = parse(ts, file, source);
  if (!sf) return null;
  let found: string | null = null;
  const nameOf = (name: tsType.Node | undefined): string | null =>
    name && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) && ROUTING_KEYS.includes(name.text) ? name.text : null;
  const visit = (node: tsType.Node): void => {
    if (found) return;
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) || ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node)) found = nameOf(node.name);
    else if (ts.isPropertyAccessExpression(node)) found = nameOf(node.name);
    else if (ts.isElementAccessExpression(node)) found = nameOf(node.argumentExpression);
    if (!found) ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

const PROBES_WRAPPER = 'withPatchstackProbes';

/** `import { withPatchstackProbes } from '@patchstack/connect/probes'`, that name alone. */
function probesWrapperImport(ts: Compiler, s: tsType.ImportDeclaration): boolean {
  const clause = s.importClause;
  if (!ts.isStringLiteral(s.moduleSpecifier) || s.moduleSpecifier.text !== '@patchstack/connect/probes') return false;
  if (!clause || clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) return false;
  const [only, ...rest] = clause.namedBindings.elements;
  return rest.length === 0 && !!only && !only.isTypeOnly && !only.propertyName && only.name.text === PROBES_WRAPPER;
}

/**
 * Only literal paths, a terminal catch-all, and every path but those one negative lookahead names
 * (`/((?!_next/static|favicon.ico|.*\\.svg$).*)`, the stock Next.js and Supabase matcher) are widened
 * automatically.
 */
function matcherRegex(value: string): string | null {
  if (value === '/:path*') return '^/';
  const except = /^\/\(\(\?!((?:[^()]|\((?:\?:)?[^()]*\))*)\)\.\*\)$/.exec(value);
  if (except) {
    const pattern = `^/(?!${except[1]}).*$`;
    try {
      new RegExp(pattern);
      return pattern;
    } catch {
      return null;
    }
  }
  if (!/^\/[\w-]+(?:\/[\w-]+)*(?:\/:\w+\*)?$/.test(value)) return null;
  const catchAll = /\/:\w+\*$/.test(value);
  const prefix = value.replace(/\/:\w+\*$/, '');
  // Next also routes normalized data requests and the optional .json variant through middleware.
  return `^(?:/_next/data/[^/]+)?${prefix}${catchAll ? '(?:/.*)?' : ''}(?:\\.json)?/?$`;
}

function middlewareScope(ts: Compiler, sf: tsType.SourceFile): { tests: string[]; edits: Edit[] } | null {
  const configs = sf.statements.filter(s => ts.isVariableStatement(s) && exported(ts, s))
    .flatMap(s => [...(s as tsType.VariableStatement).declarationList.declarations])
    .filter(d => ts.isIdentifier(d.name) && d.name.text === 'config');
  if (!configs.length) {
    // A re-exported config cannot be inspected without evaluating another module.
    if (sf.statements.some(s => ts.isExportDeclaration(s))) return null;
    return { tests: [], edits: [] };
  }
  const config = configs[0]?.initializer;
  if (configs.length !== 1 || !config || !ts.isObjectLiteralExpression(config)) return null;
  if (config.properties.some(p => !ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name))) return null;
  const matcher = config.properties.find(p => p.name?.getText(sf) === 'matcher') as tsType.PropertyAssignment | undefined;
  if (!matcher) return { tests: [], edits: [] };
  const values = ts.isArrayLiteralExpression(matcher.initializer) ? [...matcher.initializer.elements] : [matcher.initializer];
  if (!values.length || !values.every(v => ts.isStringLiteral(v))) return null;
  const tests = values.map(v => matcherRegex((v as tsType.StringLiteral).text));
  if (tests.some(v => v === null)) return null;
  return {
    tests: tests as string[],
    edits: [{ start: matcher.initializer.getStart(sf), end: matcher.initializer.end, text: '"/:path*"' }],
  };
}

function requestName(ts: Compiler, fn: tsType.FunctionLikeDeclaration): string | null {
  const param = fn.parameters[0];
  if (!param) return 'psRequest';
  if (!ts.isIdentifier(param.name) || param.dotDotDotToken || param.initializer || param.questionToken) return null;
  return param.name.text;
}

function requestParameter(fn: tsType.FunctionLikeDeclaration, file: string): Edit[] {
  return fn.parameters.length ? [] : [{ start: fn.parameters.pos, end: fn.parameters.pos,
    text: file.endsWith('.ts') ? 'psRequest: Request' : 'psRequest' }];
}

function importPosition(ts: Compiler, sf: tsType.SourceFile): number {
  let position = 0;
  for (const statement of sf.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    position = statement.end;
  }
  return position;
}

// Middleware screens every request. A route handler skips a request the middleware marked as screened.
function guardCall(request: string, route: boolean): string {
  return route ? `screenPatchstackRequest(${request}, psProtection)` : `psProtection.fetchGuard()(${request})`;
}

function prelude(request: string, marker: string, route: boolean): string {
  return `\n  ${marker}\n  const psProtection = await getPatchstackProtection();\n  const psBlocked = psProtection && await ${guardCall(request, route)};\n  if (psBlocked) return psBlocked;\n  // #endregion\n`;
}

// The handler's own code runs as a probe request, so a probe rule that blocks inside it (in a dependency it
// calls, before or after an await) answers 403. Without one, an edge route or middleware, which has no
// Node server seam around it, would only report.
const PROBE_OPEN = '  const psHandle = async () => {\n';
function probeClose(request: string): string {
  return `  };\n  return psProtection ? psProtection.probeRequest(${request}, psHandle) : psHandle();\n`;
}
const compact = (text: string) => text.replace(/\s+/g, '');

/** The `psHandle` function a wired handler runs its body in, as a probe request. */
function isProbeHandle(ts: Compiler, sf: tsType.SourceFile, node: tsType.Node): boolean {
  return ts.isArrowFunction(node) && ts.isVariableDeclaration(node.parent) && node.parent.name.getText(sf) === 'psHandle';
}

function isProbeReturn(sf: tsType.SourceFile, node: tsType.ReturnStatement, request: string): boolean {
  return compact(node.getText(sf)) === compact(`return psProtection ? psProtection.probeRequest(${request}, psHandle) : psHandle();`);
}

/** Whether a wired handler already runs its body as a probe request. */
function probeScoped(ts: Compiler, sf: tsType.SourceFile, fn: tsType.FunctionLikeDeclaration): boolean {
  const body = fn.body;
  const request = requestName(ts, fn);
  if (!request || !body || !ts.isBlock(body)) return false;
  const statements = body.statements;
  const last = statements[statements.length - 1];
  return statements.length >= 5 && !!last && ts.isReturnStatement(last) && isProbeReturn(sf, last, request)
    && statements.slice(3, -1).filter(s => ts.isVariableStatement(s)
      && s.declarationList.declarations.some(d => d.initializer && isProbeHandle(ts, sf, d.initializer))).length === 1;
}

/** Edits that run an already wired handler's body, after its prelude, as a probe request. */
function probeScopeEdits(ts: Compiler, sf: tsType.SourceFile, fn: tsType.FunctionLikeDeclaration, request: string, source: string): Edit[] {
  const body = fn.body as tsType.Block;
  const prelude = body.statements[2]!;
  const region = source.indexOf('// #endregion', prelude.end);
  const next = body.statements[3];
  const lineEnd = region === -1 ? -1 : source.indexOf('\n', region);
  const start = region !== -1 && lineEnd !== -1 && (!next || region < next.getStart(sf)) ? lineEnd + 1 : prelude.end;
  const closing = body.end - 1;
  return [{ start, end: start, text: (start === prelude.end ? '\n' : '') + PROBE_OPEN }, { start: closing, end: closing, text: probeClose(request) }];
}

/** The literal a route's segment config exports as `name`; undefined where it exports none, null for anything else. */
function segmentConfig(ts: Compiler, sf: tsType.SourceFile, name: string): string | null | undefined {
  for (const s of sf.statements) {
    if (!exported(ts, s)) continue;
    if (ts.isFunctionDeclaration(s) && s.name?.text === name) return null;
    if (!ts.isVariableStatement(s)) continue;
    const found = s.declarationList.declarations.find(d => ts.isIdentifier(d.name) && d.name.text === name);
    if (!found) continue;
    let value = found.initializer;
    while (value && (ts.isAsExpression(value) || ts.isSatisfiesExpression(value))) value = value.expression;
    return value && (ts.isStringLiteralLike(value) || ts.isNumericLiteral(value)) ? value.text : null;
  }
  return undefined;
}

/** Whether `fn` reads its request, or any argument in a way that does not name it. The method and `nextUrl.pathname` keep a route static. */
function readsRequest(ts: Compiler, fn: tsType.FunctionLikeDeclaration): boolean {
  const name = fn.parameters[0]?.name;
  if (!name) return false;
  if (!ts.isIdentifier(name)) return true;
  const member = (node: tsType.Node, key: string): node is tsType.PropertyAccessExpression => ts.isPropertyAccessExpression(node) && node.name.text === key;
  const visit = (node: tsType.Node): boolean => {
    const object = member(node, 'method') ? node.expression : member(node, 'pathname') && member(node.expression, 'nextUrl') ? node.expression.expression : null;
    if (object && ts.isIdentifier(object) && object.text === name.text) return false;
    return (ts.isIdentifier(node) && node.text === name.text) || (ts.forEachChild(node, visit) ?? false);
  };
  return fn.body !== undefined && visit(fn.body);
}

/** What makes a GET static that says nothing of it: the Next.js version, or a static export of the whole app. */
export type StaticByDefault = boolean | 'export';
/** `declared`: static, as its file or the app says. `maybe`: static unless something it calls reads the request. */
export type StaticRoute = 'declared' | 'maybe';

/**
 * The route handlers Next.js may answer from a response made at build time or kept since. The guard's
 * wrapper reads the request, which fails such a build or makes the route run on every request, so these stay
 * as they are; the middleware screens their requests. Next.js runs a route on every request where the
 * handler reads the request, or the file has another method, whatever else the file says of it.
 */
function staticHandlers(ts: Compiler, file: string, sf: tsType.SourceFile, byDefault: StaticByDefault): { kind: StaticRoute; found: Set<tsType.Node> } | null {
  const all = handlers(ts, sf, METHODS);
  const dynamic = segmentConfig(ts, sf, 'dynamic');
  if (dynamic === 'force-dynamic') return null;
  // Every method of such a file is given a request without its headers, which cannot be read as one.
  if (dynamic !== undefined && dynamic !== 'auto') return { kind: dynamic === null ? 'maybe' : 'declared', found: new Set<tsType.Node>(all) };
  const gets = handlers(ts, sf, new Set(['GET', 'HEAD']));
  if (gets.length !== all.length || sf.statements.some(s => ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) && s.moduleSpecifier.text === 'next/headers')) return null;
  const found = new Set<tsType.Node>(gets.filter(fn => !readsRequest(ts, fn)));
  if (found.size === 0) return null;
  if (byDefault === 'export' || segmentConfig(ts, sf, 'generateStaticParams') !== undefined) return { kind: 'declared', found };
  const revalidate = segmentConfig(ts, sf, 'revalidate');
  if (revalidate !== undefined) return revalidate === '0' ? null : { kind: 'maybe', found };
  return byDefault && !/[\\/]\[/.test(file) ? { kind: 'maybe', found } : null;
}

/** The handlers the guard wraps: all but the static ones nothing has wrapped. */
function guardedHandlers(ts: Compiler, file: string, sf: tsType.SourceFile, route: boolean, staticByDefault: StaticByDefault) {
  if (!route) return handlers(ts, sf, new Set([/proxy\.[jt]s$/.test(file) ? 'proxy' : 'middleware']));
  const kept = staticHandlers(ts, file, sf, staticByDefault);
  return handlers(ts, sf, METHODS).filter(fn => !kept?.found.has(fn) || /\bpsProtection\b/.test(fn.getText(sf)));
}

/** How every handler of the route file is static, where it rightly has no wrapper; else null. */
export function nextRouteStatic(ts: Compiler, file: string, source: string, staticByDefault: StaticByDefault): StaticRoute | null {
  const sf = parse(ts, file, source);
  if (!sf || sf.statements.some(s => ts.isExportDeclaration(s) || ts.isExportAssignment(s))) return null;
  const count = methodExportCount(ts, sf);
  const whole = count > 0 && handlers(ts, sf, METHODS).length === count && guardedHandlers(ts, file, sf, true, staticByDefault).length === 0;
  return whole ? staticHandlers(ts, file, sf, staticByDefault)?.kind ?? null : null;
}

/** Whether the route file, wired, may have been static without the wrapper: for its owner to say. */
export function nextRouteKeptWired(ts: Compiler, file: string, source: string, staticByDefault: StaticByDefault): boolean {
  const plain = unwireNextSource(ts, file, source, true);
  const sf = plain === null ? null : parse(ts, file, plain);
  return sf !== null && staticHandlers(ts, file, sf, staticByDefault)?.kind === 'maybe';
}

/**
 * The source with the wrapper an earlier version put on a static handler taken off, or null: `source` has none,
 * or one edited since. Only where the file or the app says it is static: a handler that calls something that
 * reads the request looks the same as a static one, and would lose its guard.
 */
export function unwrapStaticNextRoute(ts: Compiler, file: string, source: string, guardImport: string, marked: boolean, staticByDefault: StaticByDefault): string | null {
  const plain = unwireNextSource(ts, file, source, true);
  const sf = plain === null ? null : parse(ts, file, plain);
  if (plain === null || !sf || staticHandlers(ts, file, sf, staticByDefault)?.kind !== 'declared') return null;
  const next = composeNextRoute(ts, file, plain, guardImport, marked, { staticByDefault }) ?? plain;
  return next === source ? null : next;
}

/** A handler `protect` wired before its body ran as a probe request, now run as one; null when there is none. */
export function scopeNextProbes(ts: Compiler, file: string, source: string, guardImport: string, route: boolean, staticByDefault: StaticByDefault = false): string | null {
  if (!nextSourceWired(ts, file, source, guardImport, route, staticByDefault)) return null;
  const sf = parse(ts, file, source);
  if (!sf) return null;
  const found = guardedHandlers(ts, file, sf, route, staticByDefault);
  const edits: Edit[] = [];
  for (const fn of found) {
    if (probeScoped(ts, sf, fn)) continue;
    const request = requestName(ts, fn);
    // A name the wrapping would shadow, or a partly wrapped handler: left for a person to wire.
    if (!request || /\bpsHandle\b/.test(fn.getText(sf))) return null;
    edits.push(...probeScopeEdits(ts, sf, fn, request, source));
  }
  return edits.length ? apply(source, edits) : null;
}

/** Whether every handler in the file runs its body as a probe request. */
export function nextProbesScoped(ts: Compiler, file: string, source: string, route: boolean, staticByDefault: StaticByDefault = false): boolean {
  const sf = parse(ts, file, source);
  if (!sf) return false;
  const found = guardedHandlers(ts, file, sf, route, staticByDefault);
  return (found.length > 0 || nextRouteStatic(ts, file, source, staticByDefault) !== null) && found.every(fn => probeScoped(ts, sf, fn));
}

function forward(expr: string, request: string): string {
  return `forwardPatchstackScreened(${expr}, ${request}, psProtection)`;
}

/** Whether control can leave the statement other than by `return` or `throw`. */
function fallsThrough(ts: Compiler, statement: tsType.Statement | undefined): boolean {
  if (!statement) return true;
  if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) return false;
  if (ts.isBlock(statement)) return fallsThrough(ts, statement.statements[statement.statements.length - 1]);
  if (ts.isIfStatement(statement)) return !statement.elseStatement
    || fallsThrough(ts, statement.thenStatement) || fallsThrough(ts, statement.elseStatement);
  return true;
}

/** `marked`: the helper exports the screened-marker functions; a customised older helper may not. */
export function composeNextMiddleware(ts: Compiler, file: string, source: string, guardImport: string, marked = true): string | null {
  const sf = parse(ts, file, source);
  if (!sf || /\b(?:psProtection|psBlocked|psRequest|psHandle|getPatchstackProtection|forwardPatchstackScreened)\b/.test(source)) return null;
  const found = handlers(ts, sf, new Set([/proxy\.[jt]s$/.test(file) ? 'proxy' : 'middleware']));
  if (found.length !== 1 || sf.statements.some(s => ts.isExportAssignment(s) || ts.isExportDeclaration(s))) return null;
  const fn = found[0]!;
  const request = requestName(ts, fn);
  const scope = middlewareScope(ts, sf);
  if (!request || !scope || !fn.body || !ts.isBlock(fn.body) || fn.asteriskToken || fn.type) return null;
  const edits = [...scope.edits, ...requestParameter(fn, file)];
  const isAsync = fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword);
  if (!isAsync) edits.push(asyncEdit(ts, sf, fn));
  // What the composition changed that its removal cannot read back from the code: recorded on the marker line.
  const restore = {
    ...(isAsync ? {} : { async: false }),
    ...(scope.edits.length ? { matcher: source.slice(scope.edits[0]!.start, scope.edits[0]!.end) } : {}),
  };
  const marker = Object.keys(restore).length ? `${NEXT_MARKER} restore=${JSON.stringify(restore)}` : NEXT_MARKER;
  const scopeCheck = scope.tests.length
    ? `  if (!${JSON.stringify(scope.tests)}.some(pattern => new RegExp(pattern).test(new URL(${request}.url).pathname))) return${marked ? ` ${forward('undefined', request)}` : ''};\n`
    : '';
  edits.push({ start: fn.body.getStart(sf) + 1, end: fn.body.getStart(sf) + 1, text: prelude(request, marker, false) + scopeCheck + PROBE_OPEN });
  // Every way out of the middleware passes on the screened marker, so the route handler does not screen again.
  const visit = (node: tsType.Node) => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node)) {
      edits.push(node.expression
        ? { start: node.expression.getStart(sf), end: node.expression.end, text: forward(`await (${node.expression.getText(sf)})`, request) }
        : { start: node.getStart(sf) + 'return'.length, end: node.getStart(sf) + 'return'.length, text: ` ${forward('undefined', request)}` });
    }
    ts.forEachChild(node, visit);
  };
  if (marked) visit(fn.body);
  if (marked && fallsThrough(ts, fn.body)) edits.push({ start: fn.body.end - 1, end: fn.body.end - 1, text: `  return ${forward('undefined', request)};\n` });
  edits.push({ start: fn.body.end - 1, end: fn.body.end - 1, text: probeClose(request) });
  const position = importPosition(ts, sf);
  edits.push({ start: position, end: position, text: `\nimport { ${marked ? 'forwardPatchstackScreened, ' : ''}getPatchstackProtection } from ${JSON.stringify(guardImport)};\n` });
  return apply(source, edits);
}

/** Makes a function that is not `async` one. */
function asyncEdit(ts: Compiler, sf: tsType.SourceFile, fn: tsType.FunctionLikeDeclaration): Edit {
  const start = ts.isFunctionDeclaration(fn)
    ? fn.getChildren(sf).find(n => n.kind === ts.SyntaxKind.FunctionKeyword)!.getStart(sf)
    : fn.getStart(sf);
  return { start, end: start, text: 'async ' };
}

/** `Response`, `NextResponse<…>`, or a union of them: what a wired handler returns besides is a `Response`. */
function responseType(ts: Compiler, type: tsType.TypeNode): boolean {
  if (ts.isParenthesizedTypeNode(type)) return responseType(ts, type.type);
  if (ts.isUnionTypeNode(type)) return type.types.every(t => responseType(ts, t));
  return ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)
    && (type.typeName.text === 'NextResponse' || (type.typeName.text === 'Response' && !type.typeArguments));
}

/**
 * The return type a wired handler has in place of the one written, which stays in it, so a type only it
 * uses is still used. Null for a type that may stand for anything but a response.
 */
function wiredReturnType(ts: Compiler, sf: tsType.SourceFile, type: tsType.TypeNode, isAsync: boolean): string | null {
  const promised = ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && type.typeName.text === 'Promise';
  if (!promised && isAsync) return null;
  const inner = promised ? (type.typeArguments?.length === 1 ? type.typeArguments[0]! : null) : type;
  return inner && responseType(ts, inner) ? `Promise<Response | (${inner.getText(sf)})>` : null;
}

/** How often `name` stands in the file as an identifier. */
function mentions(ts: Compiler, sf: tsType.SourceFile, name: string): number {
  let count = 0;
  const visit = (node: tsType.Node): void => {
    if (ts.isIdentifier(node) && node.text === name) count++;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return count;
}

/** Whether the file has a `Response` of its own (an import, a type) in place of the platform's. */
function ownResponse(ts: Compiler, sf: tsType.SourceFile): boolean {
  let own = false;
  const visit = (node: tsType.Node): void => {
    const name = (node as { name?: tsType.Node }).name;
    if (name && ts.isIdentifier(name) && name.text === 'Response'
        && (ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isTypeAliasDeclaration(node)
          || ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node) || ts.isTypeParameterDeclaration(node))) own = true;
    if (!own) ts.forEachChild(node, visit);
  };
  visit(sf);
  return own;
}

/**
 * Keep exported handlers and their input/sink expressions in place for source mapping. `imported`: other
 * source of the app imports this file, so a handler whose signature the wrapper would change is not wired.
 */
export function composeNextRoute(ts: Compiler, file: string, source: string, guardImport: string, marked = true, { staticByDefault = false, imported = false }: { staticByDefault?: StaticByDefault; imported?: boolean } = {}): string | null {
  const sf = parse(ts, file, source);
  if (!sf || /\b(?:psProtection|psBlocked|psRequest|psHandle|getPatchstackProtection|screenPatchstackRequest|screenPatchstackResponse)\b/.test(source)) return null;
  const all = handlers(ts, sf, METHODS);
  const found = guardedHandlers(ts, file, sf, true, staticByDefault);
  if (!found.length || sf.statements.some(s => ts.isExportDeclaration(s) || ts.isExportAssignment(s))) return null;
  // Unrecognized method exports must remain visible as a coverage gap, not a partial success.
  if (methodExportCount(ts, sf) !== all.length) return null;
  const edits: Edit[] = [];
  for (const fn of found) {
    const request = requestName(ts, fn);
    if (!request || !fn.body || !ts.isBlock(fn.body) || fn.asteriskToken) return null;
    const isAsync = fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) === true;
    if (!isAsync || fn.type) {
      // The return type changes: code in the file that uses the handler, or a type written on its variable,
      // is made for the one it has.
      const declared = ts.isFunctionDeclaration(fn) ? fn : fn.parent as tsType.VariableDeclaration;
      if (mentions(ts, sf, declared.name!.getText(sf)) > 1 || (ts.isVariableDeclaration(declared) && declared.type)) return null;
    }
    // `Promise<Response>` already says what a wired handler returns.
    const type = fn.type && compact(fn.type.getText(sf)) !== 'Promise<Response>' ? wiredReturnType(ts, sf, fn.type, isAsync) : undefined;
    if (type === null || (fn.type && ownResponse(ts, sf))) return null;
    if (imported && (!isAsync || type !== undefined || !fn.parameters.length)) return null;
    const returns: tsType.ReturnStatement[] = [];
    const visit = (node: tsType.Node) => {
      if (ts.isFunctionLike(node)) return;
      if (ts.isReturnStatement(node)) returns.push(node);
      ts.forEachChild(node, visit);
    };
    visit(fn.body);
    if (!returns.length || returns.some(r => !r.expression)) return null;
    for (const r of returns) {
      const expr = r.expression!;
      edits.push({ start: expr.getStart(sf), end: expr.end,
        text: `screenPatchstackResponse((${expr.getText(sf)}), ${request}, psProtection)` });
    }
    edits.push(...requestParameter(fn, file));
    if (!isAsync) edits.push(asyncEdit(ts, sf, fn));
    if (type !== undefined) edits.push({ start: fn.type!.getStart(sf), end: fn.type!.end, text: type });
    // What the removal cannot read back from the code, as for middleware.
    const restore = { ...(isAsync ? {} : { async: false }), ...(type === undefined ? {} : { type: fn.type!.getText(sf) }) };
    const marker = Object.keys(restore).length ? `${ROUTE_MARKER} restore=${JSON.stringify(restore)}` : ROUTE_MARKER;
    edits.push({ start: fn.body.getStart(sf) + 1, end: fn.body.getStart(sf) + 1, text: prelude(request, marker, marked) + PROBE_OPEN });
    edits.push({ start: fn.body.end - 1, end: fn.body.end - 1, text: probeClose(request) });
  }
  const position = importPosition(ts, sf);
  edits.push({ start: position, end: position, text: `\nimport { getPatchstackProtection, ${marked ? 'screenPatchstackRequest, ' : ''}screenPatchstackResponse } from ${JSON.stringify(guardImport)};\n` });
  return apply(source, edits);
}

export function nextSourceWired(ts: Compiler, file: string, source: string, guardImport: string, route = false, staticByDefault: StaticByDefault = false): boolean {
  const sf = parse(ts, file, source);
  if (!sf) return false;
  if (route && nextRouteStatic(ts, file, source, staticByDefault)) return true;
  const imported = sf.statements.some(s => ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier)
    && s.moduleSpecifier.text === guardImport && s.importClause?.namedBindings && ts.isNamedImports(s.importClause.namedBindings)
    && s.importClause.namedBindings.elements.some(e => !e.propertyName && e.name.text === 'getPatchstackProtection'));
  if (!imported) return false;
  if (route && !sf.statements.some(s => ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier)
    && s.moduleSpecifier.text === guardImport && s.importClause?.namedBindings && ts.isNamedImports(s.importClause.namedBindings)
    && s.importClause.namedBindings.elements.some(e => !e.propertyName && e.name.text === 'screenPatchstackResponse'))) return false;
  const found = guardedHandlers(ts, file, sf, route, staticByDefault);
  if (!found.length || sf.statements.some(s => ts.isExportDeclaration(s) || ts.isExportAssignment(s))) return false;
  if (route && methodExportCount(ts, sf) !== handlers(ts, sf, METHODS).length) return false;
  for (const fn of found) {
    const request = requestName(ts, fn);
    if (!request || !fn.body || !ts.isBlock(fn.body)) return false;
    const head = compact(fn.body.statements.slice(0, 3).map(s => s.getText(sf)).join(''));
    // A route handler wired before the screened marker existed screens every request itself: still guarded.
    const calls = route ? [guardCall(request, true), guardCall(request, false)] : [guardCall(request, false)];
    if (!calls.some(call => head === compact(`const psProtection = await getPatchstackProtection();
      const psBlocked = psProtection && await ${call};
      if (psBlocked) return psBlocked;`))) return false;
    if (route) {
      let covered = true;
      const visit = (node: tsType.Node) => {
        // The body a wired handler runs as a probe request is the handler's own code.
        if (ts.isFunctionLike(node)) {
          if (isProbeHandle(ts, sf, node)) ts.forEachChild(node, visit);
          return;
        }
        if (ts.isReturnStatement(node) && node.expression?.getText(sf) !== 'psBlocked' && !isProbeReturn(sf, node, request)) {
          const expr = node.expression;
          if (!expr || !ts.isCallExpression(expr) || expr.expression.getText(sf) !== 'screenPatchstackResponse'
              || expr.arguments[1]?.getText(sf) !== request || expr.arguments[2]?.getText(sf) !== 'psProtection') covered = false;
        }
        ts.forEachChild(node, visit);
      };
      visit(fn.body);
      if (!covered) return false;
    }
  }
  if (!route) {
    const scope = middlewareScope(ts, sf);
    if (!scope || scope.tests.some(test => test !== '^/')) return false;
  }
  return true;
}

const WIRED_NAMES = new Set(['forwardPatchstackScreened', 'getPatchstackProtection', 'screenPatchstackRequest', 'screenPatchstackResponse']);
const PRELUDE_RE = /^\n {2}\/\/ #region patchstack-next-(?:composed|route)([^\n]*)\n {2}const psProtection = await getPatchstackProtection\(\);\n {2}const psBlocked = psProtection && await [^\n]*;\n {2}if \(psBlocked\) return psBlocked;\n {2}\/\/ #endregion\n/;
const SCOPE_RE = /^ {2}if \(!\[[^\n]*\]\.some\(pattern => [^\n]*\n/;
const OPEN_RE = /^ {2}const psHandle = async \(\) => \{\n/;
const CLOSE_RE = / {2}\};\n {2}return psProtection \? psProtection\.probeRequest\(\w+, psHandle\) : psHandle\(\);\n$/;
const FALL_RE = / {2}return forwardPatchstackScreened\(undefined, \w+, psProtection\);\n$/;

/**
 * The source as it was before `composeNextMiddleware` or `composeNextRoute` wired it; null when the file holds
 * wiring in a shape this cannot take back exactly (edited since, or a matcher an older version replaced).
 */
export function unwireNextSource(ts: Compiler, file: string, source: string, route: boolean): string | null {
  let sf = parse(ts, file, source);
  if (!sf) return null;
  const names = route ? METHODS : new Set([/proxy\.[jt]s$/.test(file) ? 'proxy' : 'middleware']);
  // The managed prelude, the probe-request wrapper and the fall-through return, per handler.
  const edits: Edit[] = [];
  // Keyed by the handler's place among the file's handlers: the edits below move every later one.
  const restores: Array<{ fn: number; async?: boolean; matcher?: string; type?: string }> = [];
  for (const [index, fn] of handlers(ts, sf, names).entries()) {
    const body = fn.body;
    if (!body || !ts.isBlock(body)) continue;
    const start = body.getStart(sf) + 1;
    let inner = source.slice(start, body.end - 1);
    const head = PRELUDE_RE.exec(inner);
    if (!head) continue;
    const info = /^ restore=(.*)$/.exec(head[1]!);
    if (head[1] && !info) return null;
    let restore: { async?: boolean; matcher?: string; type?: string } = {};
    try { if (info) restore = JSON.parse(info[1]!); } catch { return null; }
    restores.push({ fn: index, ...restore });
    inner = inner.slice(head[0].length);
    for (let i = 0; i < 2; i++) {
      const found = SCOPE_RE.exec(inner) ?? OPEN_RE.exec(inner);
      if (found) inner = inner.slice(found[0].length);
    }
    inner = inner.replace(CLOSE_RE, '').replace(FALL_RE, '');
    edits.push({ start, end: body.end - 1, text: inner });
  }
  if (!edits.length) return null;
  source = apply(source, edits);
  // Each wrapped `return` back to the expression it wrapped.
  for (let pass = 0; pass < 50; pass++) {
    const tree = parse(ts, file, source);
    if (!tree) return null;
    let unwrap: Edit | null = null;
    const visit = (node: tsType.Node): void => {
      if (unwrap) return;
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.arguments.length === 3
          && node.arguments[2]!.getText(tree) === 'psProtection') {
        const callee = node.expression.text;
        const first = node.arguments[0]!;
        if (callee === 'screenPatchstackResponse' && ts.isParenthesizedExpression(first)) {
          unwrap = { start: node.getStart(tree), end: node.end, text: source.slice(first.getStart(tree) + 1, first.end - 1) };
        } else if (callee === 'forwardPatchstackScreened' && ts.isAwaitExpression(first) && ts.isParenthesizedExpression(first.expression)) {
          unwrap = { start: node.getStart(tree), end: node.end, text: source.slice(first.expression.getStart(tree) + 1, first.expression.end - 1) };
        } else if (callee === 'forwardPatchstackScreened' && first.getText(tree) === 'undefined' && ts.isReturnStatement(node.parent)
            && source[node.getStart(tree) - 1] === ' ') {
          unwrap = { start: node.getStart(tree) - 1, end: node.end, text: '' };
        }
        if (unwrap) return;
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
    if (!unwrap) break;
    source = apply(source, [unwrap]);
  }
  sf = parse(ts, file, source);
  if (!sf) return null;
  const last: Edit[] = [];
  for (const [index, fn] of handlers(ts, sf, names).entries()) {
    const restore = restores.find((r) => r.fn === index);
    if (!restore) continue;
    const param = fn.parameters[0];
    if (fn.parameters.length === 1 && param && ts.isIdentifier(param.name) && param.name.text === 'psRequest'
        && (!param.type || param.type.getText(sf) === 'Request')) {
      last.push({ start: param.getStart(sf), end: param.end, text: '' });
    }
    // An `await` added to the handler's own body since keeps it async.
    if (restore.async === false && !awaits(ts, fn)) {
      const keyword = fn.modifiers?.find((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
      if (keyword) last.push({ start: keyword.getStart(sf), end: keyword.end + 1, text: '' });
    }
    if (typeof restore.type === 'string') {
      const inner = /^Promise<Response \| \(([^]*)\)>$/.exec(fn.type?.getText(sf) ?? '')?.[1];
      // Changed since: the type is the app's now.
      if (!fn.type || inner === undefined || ![compact(inner), compact(`Promise<${inner}>`)].includes(compact(restore.type))) return null;
      const promised = /^Promise\s*</.test(restore.type);
      last.push({ start: fn.type.getStart(sf), end: fn.type.end, text: restore.async === false && awaits(ts, fn) && !promised ? `Promise<${restore.type}>` : restore.type });
    }
    if (typeof restore.matcher === 'string') {
      const config = sf.statements.filter((s) => ts.isVariableStatement(s) && exported(ts, s))
        .flatMap((s) => [...(s as tsType.VariableStatement).declarationList.declarations])
        .find((d) => ts.isIdentifier(d.name) && d.name.text === 'config')?.initializer;
      const matcher = config && ts.isObjectLiteralExpression(config)
        ? config.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText(sf) === 'matcher') as tsType.PropertyAssignment | undefined
        : undefined;
      if (!matcher || matcher.initializer.getText(sf) !== '"/:path*"') return null;
      last.push({ start: matcher.initializer.getStart(sf), end: matcher.initializer.end, text: restore.matcher });
    }
  }
  // The import the wiring added, with the line break before and after it.
  for (const s of sf.statements) {
    if (!ts.isImportDeclaration(s) || !s.importClause?.namedBindings || !ts.isNamedImports(s.importClause.namedBindings)) continue;
    const elements = s.importClause.namedBindings.elements;
    if (s.importClause.name || !elements.length || !elements.every((e) => !e.propertyName && WIRED_NAMES.has(e.name.text))) continue;
    const at = s.getStart(sf);
    if (source[at - 1] === '\n' && source[s.end] === '\n') last.push({ start: at - 1, end: s.end + 1, text: '' });
    else last.push({ start: at, end: s.end, text: '' });
  }
  source = apply(source, last);
  if (/\b(?:psRequest|psProtection|psBlocked|psHandle|getPatchstackProtection|screenPatchstackRequest|screenPatchstackResponse|forwardPatchstackScreened)\b/.test(source)) return null;
  return parse(ts, file, source) ? source : null;
}

/** Whether `fn`'s own body awaits: an `await`, or a `for await`, outside the functions nested in it. */
function awaits(ts: typeof tsType, fn: tsType.FunctionLikeDeclaration): boolean {
  const visit = (node: tsType.Node): boolean => {
    if (ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && node.awaitModifier !== undefined)) return true;
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return false;
    return ts.forEachChild(node, visit) ?? false;
  };
  return fn.body !== undefined && (ts.forEachChild(fn.body, visit) ?? false);
}

/** The middleware `protect` writes where a Next.js 16 app has none, before it is wired. */
export const NEXT_PROXY_STUB = 'export function proxy(request: Request) {}\nexport const config = { matcher: "/:path*" };\n';
