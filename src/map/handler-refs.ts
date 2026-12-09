import type { TsModule } from './types.js';
import { isFnLike } from './ast.js';
import type { Bindings } from './bindings.js';
import { declarationOf, isGlobal, isModuleLevelBinding } from './scope.js';

// --- route handlers passed by reference ---------------------------------------
// `app.get('/users/:id', getUser)` and `router.post('/orders', ctrl.create)` are how most hand-written and
// AI-built Express/Fastify/Koa apps register routes: the route table lives in one file, the handlers in a
// controllers module. Recognizing only inline handlers mapped those apps to zero endpoints, so no request
// input could ever be traced to a dependency and every finding stopped short of `reachable`.
//
// Resolution is static and bounded to the handler's own file or one local import. Only wrappers
// that forward the same arguments, and bindings that only change the receiver, preserve handler input
// coordinates.

/** A function-shaped node with parameters and a body: arrow, function expression/declaration, method. */
export type HandlerFn = { parameters: any; body?: any; modifiers?: readonly any[]; asteriskToken?: unknown };

/** A handler or wrapper the registering file imports. */
export interface HandlerImport {
  specifier: string;
  /** The export holding the handler, or `*` for the module object (`require('./c')`, `import * as c`). */
  exportName: string;
  /** For `ctrl.getUser`: the member read off the export. */
  property?: string;
}

const MAX_UNWRAP = 3;

function isFunctionNode(n: any, ts: TsModule): n is HandlerFn {
  return Boolean(n) && (isFnLike(n, ts) || ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && Boolean(n.body)));
}

function returnedExpression(fn: HandlerFn, ts: TsModule): any {
  let body = fn.body;
  if (!body) return undefined;
  if (ts.isBlock(body)) {
    const statement = body.statements[0];
    if (!statement || body.statements.length !== 1 || !ts.isReturnStatement(statement)) return undefined;
    body = statement.expression;
  }
  while (body && (ts.isParenthesizedExpression(body) || ts.isAwaitExpression(body))) body = body.expression;
  return body;
}

/** A factory whose returned function invokes the callback with the request arguments. */
function forwardsHandler(factory: HandlerFn, ts: TsModule): boolean {
  if (factory.parameters.length !== 1
    || factory.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
    || factory.asteriskToken) return false;
  const callback = factory.parameters[0];
  if (!callback || !ts.isIdentifier(callback.name) || callback.dotDotDotToken || callback.initializer) return false;
  const wrapper = returnedExpression(factory, ts);
  if (!wrapper || !isFnLike(wrapper, ts) || (ts.isFunctionExpression(wrapper) && wrapper.asteriskToken)) return false;
  let forward = returnedExpression(wrapper, ts);
  if (!forward || !ts.isCallExpression(forward)) return false;
  // A chained catch reads the callback's result after the forwarded invocation.
  if (ts.isPropertyAccessExpression(forward.expression) && forward.expression.name.text === 'catch') {
    forward = forward.expression.expression;
  }
  if (ts.isCallExpression(forward) && ts.isPropertyAccessExpression(forward.expression)
    && forward.expression.name.text === 'resolve' && isGlobal(forward.expression.expression, 'Promise', ts)
    && forward.arguments.length === 1) {
    forward = forward.arguments[0];
  }
  if (!ts.isCallExpression(forward) || declarationOf(forward.expression, ts) !== callback.name) return false;
  if (forward.arguments.length === 0 || forward.arguments.length > wrapper.parameters.length) return false;
  return forward.arguments.every((argument: any, index: number) => {
    const parameter = wrapper.parameters[index];
    if (!parameter || !ts.isIdentifier(parameter.name) || parameter.initializer) return false;
    if (parameter.dotDotDotToken) {
      return ts.isSpreadElement(argument) && declarationOf(argument.expression, ts) === parameter.name;
    }
    return declarationOf(argument, ts) === parameter.name;
  });
}

function localWrapper(callee: any, ts: TsModule): HandlerFn | undefined {
  if (!ts.isIdentifier(callee)) return undefined;
  const declaration = declarationOf(callee, ts)?.parent;
  if (declaration && ts.isVariableDeclaration(declaration) && (declaration.parent.flags & ts.NodeFlags.Const) !== 0
    && declaration.initializer && isFnLike(declaration.initializer, ts)) return declaration.initializer;
  return undefined;
}

function unwrap(node: any, ts: TsModule, importedWrapper?: (callee: any) => boolean): any {
  let cur = node;
  for (let i = 0; i < MAX_UNWRAP && cur && ts.isCallExpression(cur); i++) {
    const callee = cur.expression;
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'bind') {
      // A pre-bound positional argument shifts the request out of its original slot.
      if (cur.arguments.length > 1 || cur.arguments.some((arg: any) => ts.isSpreadElement(arg))) return undefined;
      cur = callee.expression;
      continue;
    }
    const handler = cur.arguments[0];
    if (cur.arguments.length !== 1 || !handler || ts.isSpreadElement(handler)) return undefined;
    const factory = localWrapper(callee, ts);
    if (factory ? !forwardsHandler(factory, ts) : !importedWrapper?.(callee)) return undefined;
    cur = handler;
  }
  return cur;
}

function memberOf(container: any, property: string, ts: TsModule, depth: number): HandlerFn | undefined {
  if (!container) return undefined;
  if (ts.isObjectLiteralExpression(container)) {
    for (const p of container.properties) {
      const name = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) ? p.name.text : undefined;
      if (name !== property) continue;
      if (ts.isMethodDeclaration(p) && p.body) return p;
      if (ts.isPropertyAssignment(p)) return localValue(p.initializer, ts, depth + 1);
      if (ts.isShorthandPropertyAssignment(p)) return localValue(p.name, ts, depth + 1);
    }
    return undefined;
  }
  if (ts.isClassDeclaration(container) || ts.isClassExpression(container)) {
    for (const m of container.members) {
      if (ts.isMethodDeclaration(m) && m.body && m.name && ts.isIdentifier(m.name) && m.name.text === property) return m;
      if (ts.isPropertyDeclaration(m) && m.name && ts.isIdentifier(m.name) && m.name.text === property && m.initializer) {
        return localValue(m.initializer, ts, depth + 1);
      }
    }
  }
  return undefined;
}

/** What a same-file expression holds, followed through local declarations: a function, object or class. */
function localContainer(node: any, ts: TsModule, depth: number): any {
  if (!node || depth > 6) return undefined;
  const n = unwrap(node, ts);
  if (!n) return undefined;
  if (ts.isObjectLiteralExpression(n) || ts.isClassExpression(n) || ts.isClassDeclaration(n)) return n;
  if (ts.isNewExpression(n) && ts.isIdentifier(n.expression)) return localContainer(n.expression, ts, depth + 1);
  if (ts.isIdentifier(n)) {
    const decl = declarationOf(n, ts);
    const owner = decl?.parent ?? decl;
    if (owner && ts.isClassDeclaration(owner)) return owner;
    if (decl && ts.isClassDeclaration(decl)) return decl;
    if (owner && ts.isVariableDeclaration(owner) && owner.initializer) return localContainer(owner.initializer, ts, depth + 1);
  }
  return undefined;
}

/** A same-file handler expression resolved to its function, through identifiers, members and wrappers. */
function localValue(node: any, ts: TsModule, depth = 0): HandlerFn | undefined {
  if (!node || depth > 6) return undefined;
  const n = unwrap(node, ts);
  if (!n) return undefined;
  if (isFunctionNode(n, ts)) return n;
  if (ts.isIdentifier(n)) {
    const decl = declarationOf(n, ts);
    // `declarationOf` answers with the name node or the declaration, depending on the binding form.
    for (const candidate of [decl, decl?.parent]) {
      if (!candidate) continue;
      if (ts.isFunctionDeclaration(candidate) && candidate.body) return candidate;
      if (ts.isVariableDeclaration(candidate) && candidate.initializer) return localValue(candidate.initializer, ts, depth + 1);
    }
    return undefined;
  }
  if (ts.isPropertyAccessExpression(n)) return memberOf(localContainer(n.expression, ts, depth + 1), n.name.text, ts, depth);
  return undefined;
}

/** Recover the module and export named by a direct import binding. */
function handlerImport(node: any, ts: TsModule, bindings: Bindings): HandlerImport | undefined {
  const imported = (id: any): string | undefined => {
    if (!isModuleLevelBinding(id, ts)) return undefined;
    const name = id.text;
    const spec = bindings.resolve(name);
    return bindings.originOf(name) === 'direct' ? spec : undefined;
  };
  if (ts.isIdentifier(node)) {
    const specifier = imported(node);
    if (specifier === undefined) return undefined;
    return { specifier, exportName: bindings.isPackageMember(node.text) ? (bindings.exportNameOf(node.text) ?? node.text) : 'default' };
  }
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
    const base = node.expression.text;
    const specifier = imported(node.expression);
    if (specifier === undefined) return undefined;
    return { specifier, exportName: bindings.isPackageMember(base) ? (bindings.exportNameOf(base) ?? base) : '*', property: node.name.text };
  }
  return undefined;
}

function isExpressAsyncHandler(node: any, ts: TsModule): boolean {
  const declaration = declarationOf(node, ts)?.parent;
  if (!declaration) return false;
  if (ts.isImportClause(declaration)) return declaration.name?.text === node.text
    && ts.isStringLiteralLike(declaration.parent.moduleSpecifier)
    && declaration.parent.moduleSpecifier.text === 'express-async-handler';
  if (!ts.isVariableDeclaration(declaration) || (declaration.parent.flags & ts.NodeFlags.Const) === 0) return false;
  const call = declaration.initializer;
  if (!call || !ts.isCallExpression(call) || !isGlobal(call.expression, 'require', ts)) return false;
  const specifier = call.arguments[0];
  return call.arguments.length === 1 && !!specifier && ts.isStringLiteralLike(specifier) && specifier.text === 'express-async-handler';
}

/** Resolve a non-inline route handler in the current file or return its import for later resolution. */
export function resolveHandlerArg(
  node: any,
  ts: TsModule,
  bindings: Bindings,
  loadWrapper?: (ref: HandlerImport) => HandlerFn | undefined,
): { fn: HandlerFn } | { ref: HandlerImport } | undefined {
  const n = unwrap(node, ts, (callee) => {
    const ref = handlerImport(callee, ts, bindings);
    if (!ref) return false;
    if (ref.specifier === 'express-async-handler' && isExpressAsyncHandler(callee, ts)) return true;
    const factory = loadWrapper?.(ref);
    return factory !== undefined && forwardsHandler(factory, ts);
  });
  if (!n || isFnLike(node, ts)) return undefined; // inline handlers are the caller's existing path
  if (isFnLike(n, ts)) return { fn: n };

  const ref = handlerImport(n, ts, bindings);
  if (ref) return { ref };
  const fn = localValue(n, ts);
  return fn ? { fn } : undefined;
}

// --- the other side: finding the export in the target module --------------------

interface ModuleExports {
  named: Map<string, any>;
  commonjs: Map<string, any>;
  defaultValue: any;
}

function isModuleExports(node: any, ts: TsModule): boolean {
  return ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'module'
    && node.name.text === 'exports';
}

const exportsCache = new WeakMap<object, ModuleExports>();

/** A module's exports, read once per parsed file: every route that references the module asks again. */
function collectExports(sf: any, ts: TsModule): ModuleExports {
  let ex = exportsCache.get(sf);
  if (!ex) exportsCache.set(sf, ex = readExports(sf, ts));
  return ex;
}

function readExports(sf: any, ts: TsModule): ModuleExports {
  let declarations: Map<string, any> | undefined;
  const named = new Map<string, any>();
  const commonjs = new Map<string, any>();
  let defaultValue: any;
  let exportsDetached = false;
  const isDefault = (n: any) => Boolean(n.modifiers?.some((m: any) => m.kind === ts.SyntaxKind.DefaultKeyword));
  const isExported = (n: any) => Boolean(n.modifiers?.some((m: any) => m.kind === ts.SyntaxKind.ExportKeyword));

  for (const st of sf.statements) {
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && isExported(st)) {
      if (isDefault(st)) defaultValue = st;
      else if (st.name) named.set(st.name.text, st);
    } else if (ts.isVariableStatement(st) && isExported(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer) named.set(d.name.text, d.initializer);
      }
    } else if (ts.isExportAssignment(st) && !st.isExportEquals) {
      defaultValue = st.expression;
    } else if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) {
        const local = (el.propertyName ?? el.name).text;
        declarations ??= localDeclarations(sf, ts);
        const value = declarations.get(local);
        if (value === undefined) continue;
        if (el.name.text === 'default') defaultValue = value;
        else named.set(el.name.text, value);
      }
    } else if (ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression)
      && st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const { left, right } = st.expression;
      if (isModuleExports(left, ts)) {
        defaultValue = right; // `module.exports = { a, b }` or `= router` or `= fn`
        // Members set on the replaced object are not exported, and `exports` still names that object.
        commonjs.clear();
        exportsDetached = !(ts.isBinaryExpression(right) && ts.isIdentifier(right.left) && right.left.text === 'exports');
      } else if (ts.isPropertyAccessExpression(left)) {
        const target = left.expression;
        const onExports = (ts.isIdentifier(target) && target.text === 'exports' && !exportsDetached) || isModuleExports(target, ts);
        if (onExports) commonjs.set(left.name.text, right);
      }
    }
  }
  return { named, commonjs, defaultValue };
}

/** Top-level functions, classes and variables by name; the first declaration of a name wins. */
function localDeclarations(sf: any, ts: TsModule): Map<string, any> {
  const out = new Map<string, any>();
  const add = (name: string, value: any) => { if (!out.has(name)) out.set(name, value); };
  for (const st of sf.statements) {
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) add(st.name.text, st);
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) add(d.name.text, d.initializer);
      }
    }
  }
  return out;
}

/** A value an export holds, as a handler or as something to read a member off. */
function exported(value: any, property: string | undefined, ts: TsModule): HandlerFn | undefined {
  if (value === undefined) return undefined;
  if (property === undefined) return localValue(value, ts) ?? (isFunctionNode(value, ts) ? value : undefined);
  const container = ts.isClassDeclaration(value) ? value : localContainer(value, ts, 0);
  return memberOf(container, property, ts, 0);
}

/** The function `ref` points at inside the module `sf`, or undefined when it is not statically there. */
export function findImportedHandler(sf: any, ts: TsModule, ref: Pick<HandlerImport, 'exportName' | 'property'>): HandlerFn | undefined {
  const ex = collectExports(sf, ts);
  const byName = (name: string) => ex.named.get(name) ?? ex.commonjs.get(name);
  if (ref.exportName === '*') {
    // The module object: `ctrl.getUser` is the named/CommonJS export `getUser`, or a member of
    // `module.exports = { getUser }`, or of a default-exported object or class.
    if (ref.property === undefined) return exported(ex.defaultValue, undefined, ts);
    return exported(byName(ref.property), undefined, ts) ?? exported(ex.defaultValue, ref.property, ts);
  }
  if (ref.exportName === 'default') return exported(ex.defaultValue, ref.property, ts);
  // `const { getUser } = require('./c')` reads a member of `module.exports = {…}` as well.
  return exported(byName(ref.exportName), ref.property, ts)
    ?? (ref.property === undefined ? exported(ex.defaultValue, ref.exportName, ts) : undefined);
}
