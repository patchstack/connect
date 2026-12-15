import { readFileSync } from 'node:fs';
import type { Endpoint, InputField, TsModule } from './types.js';
import type { Bindings } from './bindings.js';
import type { SinkContext } from './sinks.js';
import { buildModuleBindings } from './bindings.js';
import { LIBRARY_ROUTE_REGISTRARS, type LibraryRouteOperation, type LibraryRouteRegistrar } from './capabilities.js';
import { guessScriptKind, isFnLike, rootIdentifier, spanOf } from './ast.js';
import { declarationOf } from './scope.js';
import { withCoordinates } from './coordinates.js';
import { wholeNamespaceInput } from './flows.js';
import { joinPath, receiverName } from './mounts.js';

// Routes a LIBRARY registers on the app's router (`serve(router, Model)`, Feathers' `app.use('/x', service)`)
// never appear as `router.get(…)` in app source, so the route recognizers cannot see them. This reads the
// registering call against `LIBRARY_ROUTE_REGISTRARS` and emits one `library-route` endpoint per route
// the library serves.
//
// A path is emitted only when every piece of it is a literal the map can read: a string, a `const` holding
// one (in this file, or exported by a module it imports), or a concatenation of those. Anything else is a
// `pathDynamic` endpoint with no `route`, because a rule scoped to a guessed path protects nothing.

const MAX_RESOLVE_DEPTH = 4;
const SERVICE_METHODS = new Set(['find', 'get', 'create', 'update', 'patch', 'remove']);
const MODEL_REGISTRAR = LIBRARY_ROUTE_REGISTRARS.find((r) => r.registration === 'model-resource')!;
const SERVICE_REGISTRARS = new Map<string, LibraryRouteRegistrar>(
  LIBRARY_ROUTE_REGISTRARS.filter((r) => r.registration === 'service').map((r) => [r.package, r]),
);

/** A module read for one hop: a constant, a model, or a class it exports. */
export interface Module {
  sf: any;
  bindings: Bindings;
  file: string;
}

/** One parse per imported module per map run. */
const moduleCache = new WeakMap<object, Map<string, Module | null>>();

export function loadModule(ctx: SinkContext, fromFile: string, specifier: string, ts: TsModule): Module | undefined {
  const file = ctx.graph.resolveLocal(fromFile, specifier);
  if (!file) return undefined;
  let cache = moduleCache.get(ctx.graph);
  if (!cache) moduleCache.set(ctx.graph, cache = new Map());
  if (!cache.has(file)) {
    try {
      const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, guessScriptKind(ts, file));
      cache.set(file, { sf, bindings: buildModuleBindings(sf, ts), file });
    } catch {
      cache.set(file, null);
    }
  }
  return cache.get(file) ?? undefined;
}

export function unwrap(node: any, ts: TsModule): any {
  let cur = node;
  while (cur && (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur)
    || (ts.isSatisfiesExpression?.(cur) ?? false) || ts.isTypeAssertionExpression?.(cur))) cur = cur.expression;
  return cur;
}

/** The initializer of the `const` an identifier refers to, in its own file. */
function constInitializer(id: any, ts: TsModule): any | undefined {
  const name = declarationOf(id, ts);
  const decl = name?.parent;
  if (!decl || !ts.isVariableDeclaration(decl) || decl.name !== name) return undefined;
  return constDeclarationValue(decl, ts);
}

/**
 * A `const` declaration's initializer. An object or array a `const` holds can still be changed through it
 * (`opts.prefix = …`, `methods.push(…)`), so one that is written through anywhere in its file has no
 * static value.
 */
function constDeclarationValue(decl: any, ts: TsModule): any | undefined {
  const list = decl.parent;
  if (!list || !ts.isVariableDeclarationList(list) || (list.flags & ts.NodeFlags.Const) === 0) return undefined;
  const init = unwrap(decl.initializer, ts);
  if (init && (ts.isObjectLiteralExpression(init) || ts.isArrayLiteralExpression(init)) && ts.isIdentifier(decl.name) && isWrittenThrough(decl.name, ts)) return undefined;
  return decl.initializer;
}

const MUTATING_METHODS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin']);
const writtenThrough = new WeakMap<object, boolean>();

/** Whether any reference to the binding `name` declares is a member write, a `delete`, a mutating array method, or `Object.assign` target. */
function isWrittenThrough(name: any, ts: TsModule): boolean {
  if (writtenThrough.has(name)) return writtenThrough.get(name)!;
  let found = false;
  const isAssignmentTarget = (n: any) => {
    const parent = n.parent;
    return parent && ts.isBinaryExpression(parent) && parent.left === n
      && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  };
  const visit = (n: any) => {
    if (found) return;
    if (ts.isIdentifier(n) && n !== name && n.text === name.text && declarationOf(n, ts) === name) {
      const member = n.parent;
      if (member && (ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member)) && member.expression === n) {
        if (isAssignmentTarget(member) || ts.isDeleteExpression(member.parent)
          || (ts.isPrefixUnaryExpression(member.parent) || ts.isPostfixUnaryExpression(member.parent))
          || (ts.isPropertyAccessExpression(member) && MUTATING_METHODS.has(member.name.text) && ts.isCallExpression(member.parent) && member.parent.expression === member)) found = true;
      }
      const call = n.parent;
      if (call && ts.isCallExpression(call) && call.arguments[0] === n && ts.isPropertyAccessExpression(call.expression)
        && ts.isIdentifier(call.expression.expression) && call.expression.expression.text === 'Object'
        && ['assign', 'defineProperty', 'defineProperties', 'setPrototypeOf'].includes(call.expression.name.text)) found = true;
    }
    ts.forEachChild(n, visit);
  };
  visit(name.getSourceFile());
  writtenThrough.set(name, found);
  return found;
}

/**
 * The expression a module exports under `exportName` (`default` for the module object). Undefined when
 * more than one statement assigns that export, since which value survives depends on execution order.
 */
export function exportedExpression(mod: Module, exportName: string, ts: TsModule): any | undefined {
  const found: any[] = [];
  for (const st of mod.sf.statements) {
    if (exportName === 'default' && ts.isExportAssignment(st)) found.push(st.expression);
    const exported = st.modifiers?.some((m: any) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (exported && ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === exportName) found.push(constDeclarationValue(d, ts) ?? null);
      }
    }
    if (exported && ts.isClassDeclaration(st)) {
      const isDefault = st.modifiers?.some((m: any) => m.kind === ts.SyntaxKind.DefaultKeyword);
      if ((isDefault && exportName === 'default') || (!isDefault && st.name?.text === exportName)) found.push(st);
    }
    if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) if (el.name.text === exportName) found.push(el.propertyName ?? el.name);
    }
    if (ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression) && st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const { left, right } = st.expression;
      if (!ts.isPropertyAccessExpression(left)) continue;
      const target = left.expression;
      const isModuleExports = ts.isIdentifier(target) && target.text === 'module' && left.name.text === 'exports';
      if (isModuleExports && exportName === 'default') found.push(right);
      if (isModuleExports && ts.isObjectLiteralExpression(right)) {
        for (const p of right.properties) {
          if (ts.isShorthandPropertyAssignment(p) && p.name.text === exportName) found.push(p.name);
          else if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === exportName) found.push(p.initializer);
          else if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) found.push(null); // a spread may set it
        }
      }
      const isExportsMember = (ts.isIdentifier(target) && target.text === 'exports')
        || (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression) && target.expression.text === 'module' && target.name.text === 'exports');
      if (isExportsMember && left.name.text === exportName) found.push(right);
    }
  }
  return found.length === 1 && found[0] !== null ? found[0] : undefined;
}

/**
 * What an identifier stands for, as an expression to keep resolving: its `const` initializer in this file,
 * or what a relative import of it exports (one hop). Undefined for anything else.
 */
function follow(id: any, ts: TsModule, bindings: Bindings, ctx: SinkContext, file: string): { node: any; bindings: Bindings; file: string } | undefined {
  const decl = declarationOf(id, ts);
  if (!decl) return undefined;
  // A class declared here is itself the value.
  if (decl.parent && ts.isClassDeclaration(decl.parent)) return { node: decl.parent, bindings, file };
  if (!isImportBinding(decl, ts)) {
    const init = constInitializer(id, ts);
    return init ? { node: init, bindings, file } : undefined;
  }
  const spec = bindings.resolve(id.text);
  const mod = spec ? loadModule(ctx, file, spec, ts) : undefined;
  if (!mod) return undefined;
  const exportName = bindings.isPackageMember(id.text) ? (bindings.exportNameOf(id.text) ?? id.text) : 'default';
  const node = exportedExpression(mod, exportName, ts);
  return node ? { node, bindings: mod.bindings, file: mod.file } : undefined;
}

export function isImportBinding(decl: any, ts: TsModule): boolean {
  const p = decl.parent;
  if (!p) return false;
  if (ts.isImportClause(p) || ts.isImportSpecifier(p) || ts.isNamespaceImport(p)) return true;
  // `const x = require('./x')` / `const { x } = require('./x')`.
  const owner = ts.isBindingElement(p) ? p.parent?.parent : p;
  return Boolean(owner && ts.isVariableDeclaration(owner) && owner.initializer && ts.isCallExpression(owner.initializer)
    && ts.isIdentifier(owner.initializer.expression) && owner.initializer.expression.text === 'require');
}

/** Follow an identifier through `const`s and imports to the expression it stands for. */
function resolveValue(id: any, ts: TsModule, bindings: Bindings, ctx: SinkContext, file: string): { node: any; bindings: Bindings } | undefined {
  let cur: { node: any; bindings: Bindings; file: string } | undefined = { node: id, bindings, file };
  for (let depth = 0; cur && depth <= MAX_RESOLVE_DEPTH; depth++) {
    const n = unwrap(cur.node, ts);
    if (!ts.isIdentifier(n)) return { node: n, bindings: cur.bindings };
    cur = follow(n, ts, cur.bindings, ctx, cur.file);
  }
  return undefined;
}

/** A literal string, or undefined when any piece of it is computed at runtime. */
export function staticString(node: any, ts: TsModule, bindings: Bindings, ctx: SinkContext, file: string, depth = 0, inConcatenation = false): string | undefined {
  const n = unwrap(node, ts);
  if (!n || depth > MAX_RESOLVE_DEPTH) return undefined;
  if (ts.isStringLiteralLike(n)) return n.text;
  // A number is text only once concatenated: on its own it is not a string value.
  if (ts.isNumericLiteral(n)) return inConcatenation ? n.text : undefined;
  if (ts.isTemplateExpression(n)) {
    let out = n.head.text;
    for (const span of n.templateSpans) {
      const part = staticString(span.expression, ts, bindings, ctx, file, depth + 1, true);
      if (part === undefined) return undefined;
      out += part + span.literal.text;
    }
    return out;
  }
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    // `1 + 2 + '/x'` adds numbers before concatenating, so at least one side must be a string itself.
    const left = staticString(n.left, ts, bindings, ctx, file, depth + 1, true);
    const right = left === undefined ? undefined : staticString(n.right, ts, bindings, ctx, file, depth + 1, true);
    if (right === undefined) return undefined;
    const isNumber = (x: any) => ts.isNumericLiteral(unwrap(x, ts));
    return isNumber(n.left) && isNumber(n.right) ? undefined : left! + right;
  }
  if (ts.isIdentifier(n)) {
    const next = follow(n, ts, bindings, ctx, file);
    return next ? staticString(next.node, ts, next.bindings, ctx, next.file, depth + 1, inConcatenation) : undefined;
  }
  return undefined;
}

/**
 * An object literal's properties by name, following a `const` in this file. Null when the object is not
 * fully readable (a spread, a computed key, a non-literal), because any of those could set a path option.
 */
function staticObject(node: any, ts: TsModule): Map<string, any> | null {
  let n = unwrap(node, ts);
  if (n && ts.isIdentifier(n)) n = unwrap(constInitializer(n, ts), ts);
  if (!n || !ts.isObjectLiteralExpression(n)) return null;
  const out = new Map<string, any>();
  for (const p of n.properties) {
    if (ts.isShorthandPropertyAssignment(p)) out.set(p.name.text, p.name);
    else if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name))) {
      out.set(p.name.text, ts.isPropertyAssignment(p) ? p.initializer : p);
    } else return null;
  }
  return out;
}

/** The name an expression registers a mongoose model under: `mongoose.model('User', schema)`. */
function modelName(node: any, ts: TsModule, bindings: Bindings, ctx: SinkContext, file: string, depth = 0): string | undefined {
  const n = unwrap(node, ts);
  if (!n || depth > MAX_RESOLVE_DEPTH) return undefined;
  const fromMongoose = (expr: any) => {
    const root = rootIdentifier(expr, ts);
    return root !== undefined && bindings.resolve(root) === 'mongoose';
  };
  if (ts.isCallExpression(n)) {
    const callee = n.expression;
    const isModelCall = (ts.isPropertyAccessExpression(callee) && callee.name.text === 'model' && fromMongoose(callee.expression))
      || (ts.isIdentifier(callee) && fromMongoose(callee) && (bindings.exportNameOf(callee.text) ?? callee.text) === 'model' && bindings.isPackageMember(callee.text));
    return isModelCall && n.arguments[0] ? staticString(n.arguments[0], ts, bindings, ctx, file, depth + 1) : undefined;
  }
  // `mongoose.models.User` — an already registered model, by name.
  if (ts.isPropertyAccessExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'models' && fromMongoose(n.expression.expression)) {
    return n.name.text;
  }
  if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && fromMongoose(n.expression)
    && bindings.isPackageMember(n.expression.text) && (bindings.exportNameOf(n.expression.text) ?? n.expression.text) === 'models') {
    return n.name.text;
  }
  // `mongoose.models.User || mongoose.model('User', schema)`: both sides must agree.
  if (ts.isBinaryExpression(n) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(n.operatorToken.kind)) {
    const left = modelName(n.left, ts, bindings, ctx, file, depth + 1);
    const right = modelName(n.right, ts, bindings, ctx, file, depth + 1);
    return left !== undefined && left === right ? left : undefined;
  }
  if (ts.isIdentifier(n)) {
    const next = follow(n, ts, bindings, ctx, file);
    return next ? modelName(next.node, ts, next.bindings, ctx, next.file, depth + 1) : undefined;
  }
  return undefined;
}

/** The registrar package a callee belongs to, when it is that package's `api` export. */
function isExportCall(callee: any, pkg: string, api: string, ts: TsModule, bindings: Bindings): boolean {
  if (ts.isIdentifier(callee)) {
    return bindings.resolve(callee.text) === pkg && bindings.isPackageMember(callee.text)
      && (bindings.exportNameOf(callee.text) ?? callee.text) === api && isModuleScoped(callee, ts);
  }
  return ts.isPropertyAccessExpression(callee) && callee.name.text === api && ts.isIdentifier(callee.expression)
    && bindings.resolve(callee.expression.text) === pkg && !bindings.isPackageMember(callee.expression.text) && isModuleScoped(callee.expression, ts);
}

/** The binding is the module-level import, not a local that shadows it. */
function isModuleScoped(id: any, ts: TsModule): boolean {
  const decl = declarationOf(id, ts);
  return decl !== undefined && isImportBinding(decl, ts);
}

export interface LibraryRouteMatch {
  endpoints: Omit<Endpoint, 'file'>[];
  /** The router or app the routes were registered on, for mount prefixes. */
  receiver: string;
}

/** The `library-route` endpoints a call registers, or undefined when it is not a known registrar. */
export function libraryRoutes(node: any, ts: TsModule, bindings: Bindings, ctx: SinkContext): LibraryRouteMatch | undefined {
  const callee = node.expression;
  const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
  if (name === MODEL_REGISTRAR.api && isExportCall(callee, MODEL_REGISTRAR.package, MODEL_REGISTRAR.api, ts, bindings)) {
    return modelResourceRoutes(node, ts, bindings, ctx);
  }
  if (name === 'use' && ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
    return serviceRoutes(node, callee.expression, ts, bindings, ctx);
  }
  return undefined;
}

/**
 * The resource name a `name` option gives. Releases disagree on any value that is not a non-empty string:
 * 7.x falls back to the model's name only when the option is falsy, while 8.x and later spread the options
 * last, so a present `name` of any type wins (`/api/v1/null`). Only a non-empty string names the resource
 * the same way everywhere; anything else gives no name.
 */
function resourceName(value: any, ts: TsModule, bindings: Bindings, ctx: SinkContext): string | undefined {
  const name = staticString(value, ts, bindings, ctx, ctx.file);
  return name ? name : undefined;
}

function modelResourceRoutes(node: any, ts: TsModule, bindings: Bindings, ctx: SinkContext): LibraryRouteMatch | undefined {
  const reg = MODEL_REGISTRAR;
  const args = node.arguments;
  const router = args[reg.routerArgument!];
  const model = args[reg.modelArgument!];
  if (!router || !model) return undefined;
  const options = args[reg.optionsArgument!];
  const fields = options === undefined ? new Map<string, any>() : staticObject(options, ts);
  const read = (key: 'prefix' | 'version') => {
    if (!fields) return undefined;
    const value = fields.get(key);
    return value === undefined ? reg.defaults![key] : staticString(value, ts, bindings, ctx, ctx.file);
  };
  // `lowercase` and `plural` renamed the resource in earlier releases; with them the name is not certain.
  const renamed = fields !== null && (fields.has('lowercase') || fields.has('plural'));
  const resource = fields === null || renamed ? undefined
    : fields.has('name') ? resourceName(fields.get('name'), ts, bindings, ctx) : modelName(model, ts, bindings, ctx, ctx.file);
  const prefix = read('prefix');
  const version = read('version');
  let paths: { collection: string; member: string } | undefined;
  if (prefix !== undefined && version !== undefined && resource !== undefined) {
    let member = `${prefix}${version}/${resource}`;
    if (!member.includes('/:id')) member += '/:id';
    const collection = member.replace('/:id', '');
    if (collection.startsWith('/')) paths = { collection, member };
  }
  return {
    receiver: ts.isIdentifier(router) ? receiverName(router, ts) : '#unknown',
    endpoints: reg.operations.map((op) => routeEndpoint(reg, op, paths, node)),
  };
}

/** The Feathers transport package an app was built with: `express(feathers())`, `koa(feathers())`. */
function serviceAppPackage(app: any, ts: TsModule, bindings: Bindings): string | undefined {
  const init = unwrap(constInitializer(app, ts), ts);
  if (!init || !ts.isCallExpression(init) || !ts.isIdentifier(init.expression)) return undefined;
  const wrapper = init.expression;
  const pkg = bindings.resolve(wrapper.text);
  if (!pkg || !SERVICE_REGISTRARS.has(pkg) || !isModuleScoped(wrapper, ts)) return undefined;
  const exported = bindings.isPackageMember(wrapper.text) ? (bindings.exportNameOf(wrapper.text) ?? wrapper.text) : 'default';
  // `@feathersjs/express` exports the wrapper as its default; `@feathersjs/koa` only as `koa`.
  if (exported !== (pkg === '@feathersjs/koa' ? 'koa' : 'default')) return undefined;
  const core = unwrap(init.arguments[0], ts);
  if (!core || !ts.isCallExpression(core) || !ts.isIdentifier(core.expression)) return undefined;
  const coreName = core.expression;
  if (bindings.resolve(coreName.text) !== '@feathersjs/feathers' || !isModuleScoped(coreName, ts)) return undefined;
  const coreExport = bindings.isPackageMember(coreName.text) ? (bindings.exportNameOf(coreName.text) ?? coreName.text) : 'default';
  return ['default', 'feathers'].includes(coreExport) ? pkg : undefined;
}

/**
 * Where an app's REST transport is first configured (`app.configure(rest())`), or undefined when it never
 * is. Without it no service is served over HTTP, and a service registered before it is not served either:
 * the transport hooks each service in as it is registered, so one registered earlier is found by the
 * router but has no REST handler (5.x answers with an error, 4.x never routes it).
 */
const restApps = new WeakMap<object, number | undefined>();

function restConfiguredAt(appDecl: any, pkg: string, ts: TsModule, bindings: Bindings): number | undefined {
  if (restApps.has(appDecl)) return restApps.get(appDecl);
  let at: number | undefined;
  const isRest = (expr: any) => {
    const callee = unwrap(expr, ts);
    if (!callee || !ts.isCallExpression(callee)) return false;
    const fn = callee.expression;
    if (ts.isIdentifier(fn)) return bindings.resolve(fn.text) === pkg && bindings.isPackageMember(fn.text) && (bindings.exportNameOf(fn.text) ?? fn.text) === 'rest';
    return ts.isPropertyAccessExpression(fn) && fn.name.text === 'rest' && ts.isIdentifier(fn.expression)
      && bindings.resolve(fn.expression.text) === pkg && !bindings.isPackageMember(fn.expression.text);
  };
  const visit = (n: any) => {
    if (at !== undefined) return;
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'configure'
      && ts.isIdentifier(n.expression.expression) && declarationOf(n.expression.expression, ts) === appDecl && isRest(n.arguments[0])) {
      at = n.getEnd();
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(appDecl.getSourceFile());
  restApps.set(appDecl, at);
  return at;
}

/** The methods a service exposes over REST, `'unknown'` when they cannot be read, or null when it is not a service. */
type ServiceMethods = ReadonlySet<string> | 'unknown' | null;

/**
 * Packages whose service classes and factories implement every standard method: the Feathers database
 * adapters. Any other package's service exposes methods the map cannot list.
 */
const FULL_SERVICE_PACKAGES = new Set([
  '@feathersjs/memory', '@feathersjs/mongodb', '@feathersjs/knex',
  'feathers-memory', 'feathers-mongoose', 'feathers-mongodb', 'feathers-sequelize', 'feathers-knex', 'feathers-nedb', 'feathers-objection',
]);
/** Feathers services from other packages whose methods are fixed, by export name. */
const KNOWN_SERVICE_EXPORTS: Record<string, Record<string, readonly string[]>> = {
  '@feathersjs/authentication': { AuthenticationService: ['create', 'remove'] },
};

/** Feathers' Express transport hands an object with `set` or `handle` to Express as middleware, whatever else it has. */
const MIDDLEWARE_MARKERS = new Set(['set', 'handle']);

function memberMethods(members: readonly any[], ts: TsModule): { methods: Set<string>; middleware: boolean; opaque: boolean } {
  const methods = new Set<string>();
  let middleware = false;
  let opaque = false;
  for (const m of members) {
    const key = m.name && (ts.isIdentifier(m.name) || ts.isStringLiteralLike(m.name)) ? m.name.text : undefined;
    if (key === undefined) {
      if (!ts.isConstructorDeclaration?.(m) && !ts.isClassStaticBlockDeclaration?.(m)) opaque = true; // a spread or computed key
      continue;
    }
    if (m.modifiers?.some((x: any) => x.kind === ts.SyntaxKind.StaticKeyword)) continue;
    if (SERVICE_METHODS.has(key)) methods.add(key);
    if (MIDDLEWARE_MARKERS.has(key)) middleware = true;
  }
  return { methods, middleware, opaque };
}

/** What a package export used as a service exposes. */
function packageServiceMethods(spec: string | undefined, exportName: string | undefined): ServiceMethods {
  if (!spec || spec === '@feathersjs/express' || spec === '@feathersjs/koa') return null; // middleware live here
  if (FULL_SERVICE_PACKAGES.has(spec)) return SERVICE_METHODS;
  const known = exportName !== undefined ? KNOWN_SERVICE_EXPORTS[spec]?.[exportName] : undefined;
  if (known) return new Set(known);
  return spec.startsWith('@feathersjs/') || /^feathers-[a-z0-9-]+$/.test(spec) ? 'unknown' : null;
}

/** The export a callee names in its package: a named import, or a member of the module object. */
function packageExportOf(callee: any, ts: TsModule, bindings: Bindings): { spec?: string; exportName?: string } {
  if (ts.isIdentifier(callee)) {
    return { spec: bindings.resolve(callee.text), exportName: bindings.isPackageMember(callee.text) ? (bindings.exportNameOf(callee.text) ?? callee.text) : 'default' };
  }
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && !bindings.isPackageMember(callee.expression.text)) {
    return { spec: bindings.resolve(callee.expression.text), exportName: callee.name.text };
  }
  return { spec: bindings.resolve(rootIdentifier(callee, ts) ?? '') };
}

function classServiceMethods(cls: any, ts: TsModule, bindings: Bindings): ServiceMethods {
  const own = memberMethods(cls.members ?? [], ts);
  if (own.middleware) return null;
  const parent = (cls.heritageClauses ?? []).find((c: any) => c.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
  if (!parent) return own.methods.size > 0 ? own.methods : null;
  const { spec, exportName } = packageExportOf(unwrap(parent, ts), ts, bindings);
  const inherited = packageServiceMethods(spec, exportName);
  if (inherited === 'unknown') return 'unknown';
  if (inherited !== null) return new Set([...inherited, ...own.methods]);
  // A parent the map cannot see may add methods, or the middleware markers.
  return own.methods.size > 0 ? 'unknown' : null;
}

/**
 * Whether an `app.use` argument is a service and which methods it serves. Feathers decides at runtime by
 * looking for a service method; statically, only shapes that show one are accepted: an object with a
 * service method, an instance of a class with one, or what a Feathers package returns.
 */
function serviceMethods(node: any, ts: TsModule, bindings: Bindings, ctx: SinkContext, file: string, depth = 0): ServiceMethods {
  const n = unwrap(node, ts);
  if (!n || depth > MAX_RESOLVE_DEPTH || isFnLike(n, ts)) return null;
  if (ts.isObjectLiteralExpression(n)) {
    const own = memberMethods(n.properties, ts);
    if (own.middleware || own.methods.size === 0) return null;
    return own.opaque ? 'unknown' : own.methods;
  }
  if (ts.isNewExpression(n) || ts.isCallExpression(n)) {
    const callee = unwrap(n.expression, ts);
    const { spec, exportName } = packageExportOf(callee, ts, bindings);
    const fromPackage = packageServiceMethods(spec, exportName);
    if (fromPackage !== null) return fromPackage;
    if (!ts.isNewExpression(n) || !ts.isIdentifier(callee)) return null;
    const target = resolveValue(callee, ts, bindings, ctx, file);
    return target && (ts.isClassDeclaration(target.node) || ts.isClassExpression(target.node)) ? classServiceMethods(target.node, ts, target.bindings) : null;
  }
  if (ts.isIdentifier(n)) {
    const init = constInitializer(n, ts);
    return init !== undefined ? serviceMethods(init, ts, bindings, ctx, file, depth + 1) : null;
  }
  return null;
}

/** A function or a list of them: what the Feathers Express `use` passes on as middleware. */
function isMiddleware(node: any, ts: TsModule): boolean {
  const n = unwrap(node, ts);
  if (isFnLike(n, ts) || ts.isArrayLiteralExpression(n)) return true;
  if (!ts.isIdentifier(n)) return false;
  const decl = declarationOf(n, ts)?.parent;
  if (decl && ts.isFunctionDeclaration(decl)) return true;
  const init = unwrap(constInitializer(n, ts), ts);
  return Boolean(init && (isFnLike(init, ts) || ts.isArrayLiteralExpression(init)));
}

function serviceRoutes(node: any, app: any, ts: TsModule, bindings: Bindings, ctx: SinkContext): LibraryRouteMatch | undefined {
  const pkg = serviceAppPackage(app, ts, bindings);
  const reg = pkg ? SERVICE_REGISTRARS.get(pkg) : undefined;
  const appDecl = declarationOf(app, ts);
  if (!reg || !appDecl) return undefined;
  const restAt = restConfiguredAt(appDecl, pkg!, ts, bindings);
  if (restAt === undefined || node.getStart() < restAt) return undefined;
  const [pathArg, ...rest] = node.arguments;
  if (!pathArg) return undefined;
  // Express: `app.use(path, ...middleware, service, options?)`, middleware being functions or arrays.
  // Koa: `app.use(path, service, options?)`, with no middleware in between.
  const [service, options] = pkg === '@feathersjs/express' ? rest.filter((a: any) => !isMiddleware(a, ts)) : rest;
  const methods = service ? serviceMethods(service, ts, bindings, ctx, ctx.file) : null;
  if (methods === null) return undefined;

  const operations = exposedOperations(reg.operations, methods, options, ts, bindings, ctx);
  const path = staticString(pathArg, ts, bindings, ctx, ctx.file);
  let paths: { collection: string; member: string } | undefined;
  if (path !== undefined && operations.known) {
    const collection = `/${path.replace(/^\/+|\/+$/g, '')}`;
    paths = { collection, member: joinPath(collection, ':id') };
  }
  return {
    receiver: receiverName(app, ts),
    endpoints: operations.list.map((op) => routeEndpoint(reg, op, paths, node)),
  };
}

/**
 * The operations a service serves. A literal `options.methods` decides them, as in Feathers, and a name
 * outside the standard set is a custom method, served by POST. Without the option, the service's own
 * methods decide. When neither can be read, every operation is listed with `known: false`, so none of
 * them gets a route.
 */
function exposedOperations(
  all: readonly LibraryRouteOperation[],
  methods: ServiceMethods,
  options: any,
  ts: TsModule,
  bindings: Bindings,
  ctx: SinkContext,
): { list: readonly LibraryRouteOperation[]; known: boolean } {
  const unknown = { list: all, known: false };
  let names: string[] | undefined;
  if (options !== undefined) {
    const fields = staticObject(options, ts);
    if (fields === null) return unknown;
    const declared = fields.get('methods');
    if (declared !== undefined) {
      const list = staticArray(declared, ts, bindings, ctx);
      if (!list) return unknown;
      names = [];
      for (const el of list.elements) {
        const value = staticString(el, ts, list.bindings, ctx, list.file);
        if (value === undefined) return unknown;
        names.push(value);
      }
    }
  }
  if (names === undefined) {
    if (methods === 'unknown' || methods === null) return unknown;
    names = [...methods];
  }
  const custom = names.filter((m) => !SERVICE_METHODS.has(m));
  return {
    known: true,
    list: [
      ...all.filter((op) => names!.includes(op.operation)),
      ...custom.map((operation): LibraryRouteOperation => ({ operation, method: 'POST', at: 'collection', query: 'whole', body: 'whole' })),
    ],
  };
}

/** An array literal, written in place or held by a `const` here or in a module this one imports. */
function staticArray(node: any, ts: TsModule, bindings: Bindings, ctx: SinkContext): { elements: readonly any[]; bindings: Bindings; file: string } | undefined {
  let cur: { node: any; bindings: Bindings; file: string } | undefined = { node, bindings, file: ctx.file };
  for (let depth = 0; cur && depth <= MAX_RESOLVE_DEPTH; depth++) {
    const n = unwrap(cur.node, ts);
    if (ts.isArrayLiteralExpression(n)) {
      return n.elements.some((e: any) => ts.isSpreadElement(e) || ts.isOmittedExpression(e)) ? undefined : { elements: n.elements, bindings: cur.bindings, file: cur.file };
    }
    if (!ts.isIdentifier(n)) return undefined;
    cur = follow(n, ts, cur.bindings, ctx, cur.file);
  }
  return undefined;
}

function routeEndpoint(
  reg: LibraryRouteRegistrar,
  op: LibraryRouteOperation,
  paths: { collection: string; member: string } | undefined,
  node: any,
): Omit<Endpoint, 'file'> {
  const route = paths ? (op.suffix ? joinPath(paths[op.at], op.suffix) : paths[op.at]) : undefined;
  const inputs: InputField[] = [];
  if (op.query === 'whole') inputs.push(wholeNamespaceInput('get')!);
  else if (op.query) inputs.push(...withCoordinates(op.query.map((name) => ({ name })), 'query'));
  if (op.body === 'whole') inputs.push(wholeNamespaceInput('post')!);
  return {
    name: route ?? `${reg.package} ${reg.api}`,
    entryKind: 'library-route',
    method: op.method,
    ...(route !== undefined ? { route } : {}),
    ...(route !== undefined && /(^|\/):/.test(route) ? { routeDynamic: true } : {}),
    libraryRoute: { package: reg.package, api: reg.api, operation: op.operation, ...(route === undefined ? { pathDynamic: true as const } : {}) },
    ...spanOf(node),
    inputs,
    sinks: [],
    flows: [],
  };
}
