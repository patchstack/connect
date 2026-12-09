import type { TsModule } from './types.js';
import { isFnLike } from './ast.js';
import type { Bindings } from './bindings.js';
import { declarationOf, isModuleLevelBinding } from './scope.js';

// --- route handlers passed by reference ---------------------------------------
// `app.get('/users/:id', getUser)` and `router.post('/orders', ctrl.create)` are how most hand-written and
// AI-built Express/Fastify/Koa apps register routes: the route table lives in one file, the handlers in a
// controllers module. Recognizing only inline handlers mapped those apps to zero endpoints, so no request
// input could ever be traced to a dependency and every finding stopped short of `reachable`.
//
// Resolution is static and bounded: the handler's own file, or ONE relative module it imports. A wrapper
// call with one handler argument (`asyncHandler(fn)`, `catchAsync(ctrl.list)`) and `.bind(x)` are looked
// through. Anything else (a handler from a package, a computed member, a factory that returns a handler)
// resolves to nothing, which is what it resolved to before.

/** A function-shaped node with parameters and a body: arrow, function expression/declaration, method. */
export type HandlerFn = { parameters: any; body?: any };

/** A handler the registering file imports from a relative module. */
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

/** Looks through `wrap(fn)` (one function-ish argument) and `fn.bind(x)`. */
function unwrap(node: any, ts: TsModule): any {
  let cur = node;
  for (let i = 0; i < MAX_UNWRAP && cur && ts.isCallExpression(cur); i++) {
    const callee = cur.expression;
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'bind') {
      cur = callee.expression;
      continue;
    }
    // A wrapper takes the handler as its one argument. Two or more arguments is a factory with options
    // (`rateLimit({...})`, `validate(schema, fn)`), where which argument runs per request is not knowable.
    if (cur.arguments.length !== 1) return undefined;
    cur = cur.arguments[0];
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

/**
 * The handler a route registration names, when it is not written inline: a function in the same file, or
 * a pointer into a relative module this file imports. Undefined when neither can be established.
 */
export function resolveHandlerArg(node: any, ts: TsModule, bindings: Bindings): { fn: HandlerFn } | { ref: HandlerImport } | undefined {
  const n = unwrap(node, ts);
  if (!n || isFnLike(n, ts)) return undefined; // inline handlers are the caller's existing path

  const imported = (name: string): string | undefined => {
    const spec = bindings.resolve(name);
    return spec !== undefined && spec.startsWith('.') ? spec : undefined;
  };

  // A local of the same name (a parameter, a function's own `handler`) shadows the import.
  if (ts.isIdentifier(n)) {
    const spec = isModuleLevelBinding(n, ts) ? imported(n.text) : undefined;
    if (spec !== undefined) {
      return { ref: bindings.isPackageMember(n.text)
        ? { specifier: spec, exportName: bindings.exportNameOf(n.text) ?? n.text }
        : { specifier: spec, exportName: 'default' } };
    }
    const fn = localValue(n, ts);
    return fn ? { fn } : undefined;
  }

  if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression)) {
    const base = n.expression.text;
    const spec = isModuleLevelBinding(n.expression, ts) ? imported(base) : undefined;
    if (spec !== undefined) {
      return { ref: bindings.isPackageMember(base)
        ? { specifier: spec, exportName: bindings.exportNameOf(base) ?? base, property: n.name.text }
        : { specifier: spec, exportName: '*', property: n.name.text } };
    }
    const fn = localValue(n, ts);
    return fn ? { fn } : undefined;
  }
  return undefined;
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

function collectExports(sf: any, ts: TsModule): ModuleExports {
  const named = new Map<string, any>();
  const commonjs = new Map<string, any>();
  let defaultValue: any;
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
        const value = findLocalDeclaration(sf, local, ts);
        if (value === undefined) continue;
        if (el.name.text === 'default') defaultValue = value;
        else named.set(el.name.text, value);
      }
    } else if (ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression)
      && st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const { left, right } = st.expression;
      if (isModuleExports(left, ts)) {
        defaultValue = right; // `module.exports = { a, b }` or `= router` or `= fn`
      } else if (ts.isPropertyAccessExpression(left)) {
        const target = left.expression;
        const onExports = (ts.isIdentifier(target) && target.text === 'exports') || isModuleExports(target, ts);
        if (onExports) commonjs.set(left.name.text, right);
      }
    }
  }
  return { named, commonjs, defaultValue };
}

function findLocalDeclaration(sf: any, name: string, ts: TsModule): any {
  for (const st of sf.statements) {
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name?.text === name) return st;
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === name) return d.initializer;
      }
    }
  }
  return undefined;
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
