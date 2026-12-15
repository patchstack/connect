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
interface Module {
  sf: any;
  bindings: Bindings;
  file: string;
}

/** One parse per imported module per map run. */
const moduleCache = new WeakMap<object, Map<string, Module | null>>();

function loadModule(ctx: SinkContext, fromFile: string, specifier: string, ts: TsModule): Module | undefined {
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

function unwrap(node: any, ts: TsModule): any {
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
  const list = decl.parent;
  if (!list || !ts.isVariableDeclarationList(list) || (list.flags & ts.NodeFlags.Const) === 0) return undefined;
  return decl.initializer;
}

/** The expression a module exports under `exportName` (`default` for the module object). */
function exportedExpression(mod: Module, exportName: string, ts: TsModule): any | undefined {
  for (const st of mod.sf.statements) {
    if (exportName === 'default' && ts.isExportAssignment(st)) return st.expression;
    const exported = st.modifiers?.some((m: any) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (exported && ts.isVariableStatement(st) && (st.declarationList.flags & ts.NodeFlags.Const) !== 0) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === exportName) return d.initializer;
    }
    if (exported && ts.isClassDeclaration(st)) {
      const isDefault = st.modifiers?.some((m: any) => m.kind === ts.SyntaxKind.DefaultKeyword);
      if ((isDefault && exportName === 'default') || (!isDefault && st.name?.text === exportName)) return st;
    }
    if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) if (el.name.text === exportName) return el.propertyName ?? el.name;
    }
    if (ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression) && st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const { left, right } = st.expression;
      if (!ts.isPropertyAccessExpression(left)) continue;
      const target = left.expression;
      const isModuleExports = ts.isIdentifier(target) && target.text === 'module' && left.name.text === 'exports';
      if (isModuleExports && exportName === 'default') return right;
      if (isModuleExports && ts.isObjectLiteralExpression(right)) {
        for (const p of right.properties) {
          if (ts.isShorthandPropertyAssignment(p) && p.name.text === exportName) return p.name;
          if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === exportName) return p.initializer;
        }
      }
      const isExportsMember = (ts.isIdentifier(target) && target.text === 'exports')
        || (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression) && target.expression.text === 'module' && target.name.text === 'exports');
      if (isExportsMember && left.name.text === exportName) return right;
    }
  }
  return undefined;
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

function isImportBinding(decl: any, ts: TsModule): boolean {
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
export function staticString(node: any, ts: TsModule, bindings: Bindings, ctx: SinkContext, file: string, depth = 0): string | undefined {
  const n = unwrap(node, ts);
  if (!n || depth > MAX_RESOLVE_DEPTH) return undefined;
  if (ts.isStringLiteralLike(n) || ts.isNumericLiteral(n)) return n.text;
  if (ts.isTemplateExpression(n)) {
    let out = n.head.text;
    for (const span of n.templateSpans) {
      const part = staticString(span.expression, ts, bindings, ctx, file, depth + 1);
      if (part === undefined) return undefined;
      out += part + span.literal.text;
    }
    return out;
  }
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticString(n.left, ts, bindings, ctx, file, depth + 1);
    const right = left === undefined ? undefined : staticString(n.right, ts, bindings, ctx, file, depth + 1);
    return right === undefined ? undefined : left! + right;
  }
  if (ts.isIdentifier(n)) {
    const next = follow(n, ts, bindings, ctx, file);
    return next ? staticString(next.node, ts, next.bindings, ctx, next.file, depth + 1) : undefined;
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
    : fields.has('name') ? staticString(fields.get('name'), ts, bindings, ctx, ctx.file) : modelName(model, ts, bindings, ctx, ctx.file);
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
  if (!['default', 'koa'].includes(exported)) return undefined;
  const core = unwrap(init.arguments[0], ts);
  if (!core || !ts.isCallExpression(core) || !ts.isIdentifier(core.expression)) return undefined;
  const coreName = core.expression;
  if (bindings.resolve(coreName.text) !== '@feathersjs/feathers' || !isModuleScoped(coreName, ts)) return undefined;
  const coreExport = bindings.isPackageMember(coreName.text) ? (bindings.exportNameOf(coreName.text) ?? coreName.text) : 'default';
  return ['default', 'feathers'].includes(coreExport) ? pkg : undefined;
}

/** Apps whose REST transport is configured: `app.configure(rest())`. Without it no service is served over HTTP. */
const restApps = new WeakMap<object, boolean>();

function restConfigured(appDecl: any, pkg: string, ts: TsModule, bindings: Bindings): boolean {
  if (restApps.has(appDecl)) return restApps.get(appDecl)!;
  let found = false;
  const isRest = (expr: any) => {
    const callee = unwrap(expr, ts);
    if (!callee || !ts.isCallExpression(callee)) return false;
    const fn = callee.expression;
    if (ts.isIdentifier(fn)) return bindings.resolve(fn.text) === pkg && bindings.isPackageMember(fn.text) && (bindings.exportNameOf(fn.text) ?? fn.text) === 'rest';
    return ts.isPropertyAccessExpression(fn) && fn.name.text === 'rest' && ts.isIdentifier(fn.expression)
      && bindings.resolve(fn.expression.text) === pkg && !bindings.isPackageMember(fn.expression.text);
  };
  const visit = (n: any) => {
    if (found) return;
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'configure'
      && ts.isIdentifier(n.expression.expression) && declarationOf(n.expression.expression, ts) === appDecl && isRest(n.arguments[0])) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(appDecl.getSourceFile());
  restApps.set(appDecl, found);
  return found;
}

/** Whether a class has a Feathers service method, or extends a class from a Feathers package. */
function isServiceClass(cls: any, ts: TsModule, bindings: Bindings): boolean {
  if (cls.members?.some((m: any) => (ts.isMethodDeclaration(m) || ts.isPropertyDeclaration(m)) && m.name && ts.isIdentifier(m.name) && SERVICE_METHODS.has(m.name.text))) return true;
  for (const clause of cls.heritageClauses ?? []) {
    if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
    const root = rootIdentifier(clause.types[0]?.expression, ts);
    if (root !== undefined && isFeathersPackage(bindings.resolve(root))) return true;
  }
  return false;
}

/** A Feathers package or a database adapter for it, by its published naming. */
function isFeathersPackage(spec: string | undefined): boolean {
  if (!spec) return false;
  if (spec === '@feathersjs/express' || spec === '@feathersjs/koa') return false; // middleware live here too
  return spec.startsWith('@feathersjs/') || /^feathers-[a-z0-9-]+$/.test(spec);
}

/**
 * Whether an `app.use` argument is a service rather than middleware or a router. Feathers decides at
 * runtime by looking for a service method; statically, only shapes that show one are accepted: an object
 * with a service method, an instance of a class with one, or what a Feathers adapter package returns.
 */
function isService(node: any, ts: TsModule, bindings: Bindings, ctx: SinkContext, file: string, depth = 0): boolean {
  const n = unwrap(node, ts);
  if (!n || depth > MAX_RESOLVE_DEPTH || isFnLike(n, ts)) return false;
  if (ts.isObjectLiteralExpression(n)) {
    return n.properties.some((p: any) => p.name && ts.isIdentifier(p.name) && SERVICE_METHODS.has(p.name.text));
  }
  if (ts.isClassDeclaration(n) || ts.isClassExpression(n)) return false; // a class, not an instance
  if (ts.isNewExpression(n) || ts.isCallExpression(n)) {
    const callee = unwrap(n.expression, ts);
    const root = rootIdentifier(callee, ts);
    if (root === undefined) return false;
    if (isFeathersPackage(bindings.resolve(root))) return true;
    if (!ts.isNewExpression(n) || !ts.isIdentifier(callee)) return false;
    const target = resolveValue(callee, ts, bindings, ctx, file);
    return Boolean(target && (ts.isClassDeclaration(target.node) || ts.isClassExpression(target.node)) && isServiceClass(target.node, ts, target.bindings));
  }
  if (ts.isIdentifier(n)) {
    const init = constInitializer(n, ts);
    return init !== undefined && isService(init, ts, bindings, ctx, file, depth + 1);
  }
  return false;
}

/** A function or a list of them: what the Feathers Express and Koa `use` pass on as middleware. */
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
  if (!reg || !appDecl || !restConfigured(appDecl, pkg!, ts, bindings)) return undefined;
  // `app.use(path, ...middleware, service, options?)`: middleware are functions or arrays.
  const [pathArg, ...rest] = node.arguments;
  if (!pathArg) return undefined;
  const others = rest.filter((a: any) => !isMiddleware(a, ts));
  const [service, options] = others;
  if (!service || !isService(service, ts, bindings, ctx, ctx.file)) return undefined;

  const operations = exposedOperations(reg.operations, options, ts, bindings, ctx);
  const path = staticString(pathArg, ts, bindings, ctx, ctx.file);
  let paths: { collection: string; member: string } | undefined;
  if (path !== undefined) {
    const collection = `/${path.replace(/^\/+|\/+$/g, '')}`;
    paths = { collection, member: joinPath(collection, ':id') };
  }
  return {
    receiver: receiverName(app, ts),
    endpoints: operations.map((op) => routeEndpoint(reg, op, paths, node)),
  };
}

/** `options.methods`, when literal, limits the methods served; a name outside the standard set is a custom method, served by POST. */
function exposedOperations(all: readonly LibraryRouteOperation[], options: any, ts: TsModule, bindings: Bindings, ctx: SinkContext): readonly LibraryRouteOperation[] {
  const methods = options ? staticObject(options, ts)?.get('methods') : undefined;
  let list = methods === undefined ? undefined : unwrap(methods, ts);
  if (list && ts.isIdentifier(list)) list = unwrap(constInitializer(list, ts), ts);
  if (!list || !ts.isArrayLiteralExpression(list)) return all;
  const names: string[] = [];
  for (const el of list.elements) {
    const value = staticString(el, ts, bindings, ctx, ctx.file);
    if (value === undefined) return all;
    names.push(value);
  }
  const custom = names.filter((m) => !SERVICE_METHODS.has(m));
  return [
    ...all.filter((op) => names.includes(op.operation)),
    ...custom.map((operation): LibraryRouteOperation => ({ operation, method: 'POST', at: 'collection', query: 'whole', body: 'whole' })),
  ];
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
