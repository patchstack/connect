import type { Endpoint, HandlerCall, InputField, TsModule } from './types.js';
import type { Bindings } from './bindings.js';
import type { SinkContext } from './sinks.js';
import {
  LIBRARY_MOUNT_HANDLERS,
  LIBRARY_ROUTE_TABLES,
  type LibraryRouteTable,
  type LibraryTableHandler,
  type LibraryTableRoute,
} from './capabilities.js';
import { bindingKey, isFnLike, spanOf } from './ast.js';
import { declarationOf } from './scope.js';
import { withCoordinates } from './coordinates.js';
import { wholeNamespaceInput } from './flows.js';
import { joinPath } from './mounts.js';
import { exportedExpression, isImportBinding, loadModule, staticString, unwrap, type Module } from './library-routes.js';
import { atLeast, below, ceilingAfter, inside, versionsOf, type Admitted } from './package-versions.js';

// Handlers an app does not write itself: what a library call returns, exported from a Next.js route file
// (`export const { GET, POST } = toNextJsHandler(auth)`, `export { handler as GET }`) or mounted on a router
// (`app.all('/api/auth/*', toNodeHandler(auth))`, `app.use('/trpc', createExpressMiddleware(opts))`). The
// map cannot read such a handler, but the route it is served at is known, so it becomes an endpoint with a
// route and no flows (`handlerCall`). When the call is a handler from `LIBRARY_ROUTE_TABLES`, the library's
// route table under that mount point is emitted too, as `library-route` endpoints, provided every input to
// it is a literal: a wrong route is worse than a missing one.

const MAX_TRACE_DEPTH = 6;
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const ARRAY_MUTATORS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin']);

/** What a handler expression holds, followed through `const`s, destructuring, members and imports. */
export type Traced =
  | { kind: 'fn'; fn: any; local: boolean }
  /** What `call` returns, with `path` the members read off it (`handlers.GET` is `['handlers', 'GET']`). */
  | { kind: 'call'; call: any; path: string[]; bindings: Bindings; file: string }
  /** An export of a package, read directly. */
  | { kind: 'package'; package: string; exportName: string; path: string[] };

/** Local module specifiers the resolver could not place: an unresolved alias is not a package. */
const LOCAL_SPECIFIER = /^(\.|\/|@\/|~\/|#)/;

export function traceHandler(node: any, ts: TsModule, bindings: Bindings, ctx: SinkContext, file = ctx.file): Traced | undefined {
  return trace(node, ts, bindings, ctx, file, [], 0);
}

function trace(node: any, ts: TsModule, bindings: Bindings, ctx: SinkContext, file: string, path: string[], depth: number): Traced | undefined {
  const n = unwrap(node, ts);
  if (!n || depth > MAX_TRACE_DEPTH) return undefined;
  if (isFnLike(n, ts) || (ts.isFunctionDeclaration(n) && n.body)) return path.length === 0 ? { kind: 'fn', fn: n, local: file === ctx.file } : undefined;
  if (ts.isCallExpression(n)) return { kind: 'call', call: n, path, bindings, file };
  if (ts.isPropertyAccessExpression(n)) return trace(n.expression, ts, bindings, ctx, file, [n.name.text, ...path], depth + 1);
  if (ts.isElementAccessExpression(n) && n.argumentExpression && ts.isStringLiteralLike(n.argumentExpression)) {
    return trace(n.expression, ts, bindings, ctx, file, [n.argumentExpression.text, ...path], depth + 1);
  }
  if (!ts.isIdentifier(n)) return undefined;
  const decl = declarationOf(n, ts);
  if (!decl) return undefined;
  if (isImportBinding(decl, ts)) {
    const spec = bindings.resolve(n.text);
    if (!spec) return undefined;
    const exportName = bindings.isPackageMember(n.text) ? (bindings.exportNameOf(n.text) ?? n.text) : 'default';
    return traceExport(spec, exportName, path, ts, ctx, file, depth + 1);
  }
  const owner = decl.parent;
  if (owner && ts.isFunctionDeclaration(owner) && owner.body) return path.length === 0 ? { kind: 'fn', fn: owner, local: file === ctx.file } : undefined;
  if (owner && ts.isVariableDeclaration(owner) && owner.name === decl) {
    return isConst(owner, ts) ? trace(owner.initializer, ts, bindings, ctx, file, path, depth + 1) : undefined;
  }
  if (owner && ts.isBindingElement(owner)) {
    const destructured = destructuredFrom(owner, ts);
    return destructured ? trace(destructured.init, ts, bindings, ctx, file, [...destructured.path, ...path], depth + 1) : undefined;
  }
  return undefined;
}

function isConst(decl: any, ts: TsModule): boolean {
  const list = decl.parent;
  return Boolean(list && ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0);
}

/** For a name bound by `const { a: { b } } = init`: `init` and the keys read on the way (`['a', 'b']`). */
function destructuredFrom(el: any, ts: TsModule): { init: any; path: string[] } | undefined {
  const path: string[] = [];
  let cur = el;
  while (cur && ts.isBindingElement(cur)) {
    if (cur.dotDotDotToken) return undefined;
    const key = bindingKey(cur, ts);
    const pattern = cur.parent;
    if (key === undefined || !pattern || !ts.isObjectBindingPattern(pattern)) return undefined;
    path.unshift(key);
    cur = pattern.parent;
  }
  return cur && ts.isVariableDeclaration(cur) && isConst(cur, ts) && cur.initializer ? { init: cur.initializer, path } : undefined;
}

/** What module `spec` exports as `exportName`, from `file`'s point of view. */
function traceExport(spec: string, exportName: string, path: string[], ts: TsModule, ctx: SinkContext, file: string, depth: number): Traced | undefined {
  if (depth > MAX_TRACE_DEPTH) return undefined;
  const mod = loadModule(ctx, file, spec, ts);
  if (!mod) return LOCAL_SPECIFIER.test(spec) ? undefined : { kind: 'package', package: spec, exportName, path };
  const found = findExport(mod, exportName, ts);
  if (!found) return undefined;
  if ('reexport' in found) return traceExport(found.reexport.specifier, found.reexport.exportName, path, ts, ctx, mod.file, depth + 1);
  return trace(found.node, ts, mod.bindings, ctx, mod.file, [...found.path, ...path], depth + 1);
}

type FoundExport = { node: any; path: string[] } | { reexport: { specifier: string; exportName: string } };

/** Where a module defines an export: a declaration, a destructured binding, a local it names, or a re-export. */
function findExport(mod: Module, exportName: string, ts: TsModule): FoundExport | undefined {
  const isExported = (n: any) => Boolean(n.modifiers?.some((m: any) => m.kind === ts.SyntaxKind.ExportKeyword));
  const isDefault = (n: any) => Boolean(n.modifiers?.some((m: any) => m.kind === ts.SyntaxKind.DefaultKeyword));
  const found: FoundExport[] = [];
  for (const st of mod.sf.statements) {
    if (ts.isVariableStatement(st) && isExported(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) {
          if (d.name.text === exportName) found.push({ node: d.name, path: [] });
        } else {
          for (const id of boundNames(d.name, ts)) if (id.text === exportName) found.push({ node: id, path: [] });
        }
      }
    } else if (ts.isFunctionDeclaration(st) && isExported(st)) {
      if ((isDefault(st) && exportName === 'default') || (!isDefault(st) && st.name?.text === exportName)) found.push({ node: st, path: [] });
    } else if (ts.isExportAssignment(st) && !st.isExportEquals && exportName === 'default') {
      found.push({ node: st.expression, path: [] });
    } else if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) {
        if (el.name.text !== exportName) continue;
        const local = el.propertyName ?? el.name;
        if (st.moduleSpecifier && ts.isStringLiteralLike(st.moduleSpecifier)) found.push({ reexport: { specifier: st.moduleSpecifier.text, exportName: local.text } });
        else if (!st.moduleSpecifier) found.push({ node: local, path: [] });
      }
    }
  }
  if (found.length === 1) return found[0];
  if (found.length > 1) return undefined;
  // CommonJS: `module.exports = …`, `exports.handler = …`.
  const cjs = exportedExpression(mod, exportName, ts);
  return cjs ? { node: cjs, path: [] } : undefined;
}

function boundNames(name: any, ts: TsModule): any[] {
  if (ts.isIdentifier(name)) return [name];
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    return name.elements.flatMap((el: any) => (ts.isBindingElement(el) ? boundNames(el.name, ts) : []));
  }
  return [];
}

/** The module and export a call's callee names: an import, a member of an imported module object, or a local. */
export function calleeOf(call: any, ts: TsModule, bindings: Bindings): { package?: string; api?: string } {
  const callee = unwrap(call.expression, ts);
  if (ts.isIdentifier(callee)) {
    const decl = declarationOf(callee, ts);
    if (decl && isImportBinding(decl, ts)) {
      const spec = bindings.resolve(callee.text);
      const api = bindings.isPackageMember(callee.text) ? (bindings.exportNameOf(callee.text) ?? callee.text) : 'default';
      return spec && !LOCAL_SPECIFIER.test(spec) ? { package: spec, api } : { api };
    }
    return { api: callee.text };
  }
  if (ts.isPropertyAccessExpression(callee)) {
    const base = unwrap(callee.expression, ts);
    if (ts.isIdentifier(base)) {
      const decl = declarationOf(base, ts);
      if (decl && isImportBinding(decl, ts) && !bindings.isPackageMember(base.text)) {
        const spec = bindings.resolve(base.text);
        if (spec && !LOCAL_SPECIFIER.test(spec)) return { package: spec, api: callee.name.text };
      }
    }
    return { api: callee.name.text };
  }
  return {};
}

/** The package and export a traced handler came from, for `HandlerCall`. */
export function handlerOrigin(traced: Traced, ts: TsModule): { package?: string; api?: string } {
  if (traced.kind === 'package') return { package: traced.package, api: traced.exportName };
  if (traced.kind === 'call') return calleeOf(traced.call, ts, traced.bindings);
  return {};
}

/**
 * Packages whose calls build middleware: a route registration whose last argument is one of these
 * (`app.post('/y', express.json())`) passes the request on rather than answering it.
 */
const MIDDLEWARE_PACKAGES = new Set([
  'express', 'body-parser', 'cors', 'helmet', 'compression', 'cookie-parser', 'morgan', 'express-rate-limit',
  'serve-static', 'serve-favicon', 'express-session', 'csurf', 'connect-timeout', 'express-validator', 'multer',
  'method-override', 'hpp',
]);

/** Whether a traced handler is what a middleware package's call returns. */
export function isMiddlewareFactory(traced: Traced, ts: TsModule): boolean {
  const { package: pkg } = handlerOrigin(traced, ts);
  return pkg !== undefined && MIDDLEWARE_PACKAGES.has(packageRoot(pkg));
}

/** Whether a traced handler is one an app mounts with `use`: a known mount handler, or a route table's. */
export function isMountHandler(traced: Traced, ts: TsModule, ctx: SinkContext): boolean {
  if (traced.kind !== 'call' || traced.path.length > 0) return false;
  const { package: pkg, api } = calleeOf(traced.call, ts, traced.bindings);
  if (!pkg) return false;
  if (LIBRARY_MOUNT_HANDLERS.some((h) => h.package === pkg && h.api === api)) return true;
  return tableHandlerOf(traced, ts, ctx) !== undefined;
}

// --- route tables ---------------------------------------------------------------

interface TableMatch {
  table: LibraryRouteTable;
  handler: LibraryTableHandler;
  /** The call that made the library's instance, whose first argument is its options; undefined when it cannot be traced. */
  instance?: { call: any; bindings: Bindings; file: string };
}

/** Whether a callee is the call that makes a table's instance (`betterAuth`, the default export of next-auth). */
const isInstanceFactory = (c: { package?: string; api?: string }, table: LibraryRouteTable) =>
  c.package === table.package && c.api === (table.exportName ?? table.api);

const isTableCall = (traced: Traced, table: LibraryRouteTable, ts: TsModule): traced is Extract<Traced, { kind: 'call' }> =>
  traced.kind === 'call' && isInstanceFactory(calleeOf(traced.call, ts, traced.bindings), table);

/** The table handler a traced handler is, and the instance it serves. */
function tableHandlerOf(traced: Traced, ts: TsModule, ctx: SinkContext): TableMatch | undefined {
  if (traced.kind !== 'call') return undefined;
  const callee = calleeOf(traced.call, ts, traced.bindings);
  for (const table of LIBRARY_ROUTE_TABLES as readonly LibraryRouteTable[]) {
    for (const handler of table.handlers) {
      let rest: string[];
      if (handler.package !== undefined) {
        if (callee.package !== handler.package || callee.api !== handler.api) continue;
        rest = traced.path;
        if (handler.member !== undefined) {
          if (rest[0] !== handler.member) continue;
          rest = rest.slice(1);
        }
      } else {
        // A member of the instance itself: `auth.handler`.
        if (!isTableCall(traced, table, ts) || traced.path[0] !== handler.member) continue;
        rest = traced.path.slice(1);
      }
      if (handler.returns === 'handler' ? rest.length !== 0 : rest.length !== 1 || !HTTP_METHODS.has(rest[0]!)) continue;
      let instance: TableMatch['instance'] | undefined;
      if (handler.package === undefined || isInstanceFactory(callee, table)) {
        instance = { call: traced.call, bindings: traced.bindings, file: traced.file };
      } else if (handler.instanceArgument !== undefined) {
        const arg = traced.call.arguments[handler.instanceArgument];
        const inner = arg && trace(arg, ts, traced.bindings, ctx, traced.file, [], 0);
        // The instance, or a handler read off it (`toNodeHandler(auth.handler)`).
        const memberHandlers = table.handlers.filter((h) => h.package === undefined).map((h) => h.member);
        if (inner && isTableCall(inner, table, ts) && (inner.path.length === 0 || (inner.path.length === 1 && memberHandlers.includes(inner.path[0])))) {
          instance = { call: inner.call, bindings: inner.bindings, file: inner.file };
        }
      }
      // A handler of the library whose instance cannot be traced is still the library's handler: it gets no routes.
      if (!instance && handler.package === undefined) continue;
      return { table, handler, ...(instance ? { instance } : {}) };
    }
  }
  return undefined;
}

/** What a module exports under `exportName`, traced like a handler: `export { GET } from './auth'`. */
export function traceModuleExport(specifier: string, exportName: string, ts: TsModule, ctx: SinkContext): Traced | undefined {
  return traceExport(specifier, exportName, [], ts, ctx, ctx.file, 0);
}

/**
 * Routes a table emitted that are absolute (better-auth matches the whole URL against its base path): they
 * hold only if the router they were registered on is served at the root. Never serialized.
 */
export const rootOnlyRoutes = new WeakSet<object>();

/** Where a handler is served: a mount point the routes sit under, and what it accepts. */
export interface HandlerMount {
  /** For a file route: the static path above its catch-all segment. */
  prefix?: string;
  /** For a registration: the path it was registered with. */
  registrationPath?: string;
  /** For a Next.js catch-all route: the parameter's name. */
  catchAllParam?: string;
  /** Mounted with `use`, which strips nothing the library needs. */
  viaUse?: boolean;
  /** The methods the mount passes on, or undefined for every method. */
  methods?: ReadonlySet<string>;
  /** Registered on a router, whose own mount prefix applies on top. */
  onRouter?: boolean;
  /**
   * The request object the mount hands the handler: a web `Request` (App Router), Node's (Pages Router,
   * Express), or neither (a Fastify, Koa or Hono route, or a router the map cannot tell the kind of).
   */
  request: 'web' | 'node' | 'other';
}

export interface TableRoutes {
  registrar: string;
  /** The routes, or undefined when they could not be established. */
  endpoints?: Omit<Endpoint, 'file'>[];
  /** These routes are absolute: they only hold if the router they are registered on is served at the root. */
  rootOnly?: boolean;
}

/** The route table behind a traced handler, when it is a table handler; undefined otherwise. */
export function tableRoutes(traced: Traced, mount: HandlerMount, node: any, ts: TsModule, ctx: SinkContext): TableRoutes | undefined {
  const match = tableHandlerOf(traced, ts, ctx);
  if (!match) return undefined;
  const routes = establishRoutes(match, mount, ts, ctx);
  return {
    registrar: match.table.package,
    ...(routes ? { endpoints: routes.list.map((r) => tableEndpoint(match.table, r.route, r.plugin, joinPath(routes.base, r.route.path), node)) } : {}),
    ...(routes?.rootOnly ? { rootOnly: true } : {}),
  };
}

type Listed = { route: LibraryTableRoute; plugin?: string };

function establishRoutes(match: TableMatch, mount: HandlerMount, ts: TsModule, ctx: SinkContext): { base: string; list: Listed[]; rootOnly?: boolean } | undefined {
  const { table, instance } = match;
  const prefix = mount.prefix ?? (mount.registrationPath === undefined ? undefined
    : table.package === '@auth/express' ? expressAuthPrefix(mount.registrationPath) : registrationPrefix(mount.registrationPath, mount.viaUse === true));
  if (prefix === undefined) return undefined;
  const mounted = normalizeBase(prefix);
  // The handler sees every request under the mount point; a library that matches its own base path serves
  // its routes there when the base path lies under the mount point.
  const under = (basePath: string) => basePath === mounted || basePath.startsWith(`${mounted}/`);
  let base = mounted;
  const declared = declaredVersions(table, ctx);
  if (!declared || !instance) return undefined;
  // A handler handed the other kind of request object fails on every request.
  if (match.handler.request !== undefined && match.handler.request !== mount.request) return undefined;
  if (mount.viaUse) {
    for (const [pkg, since] of Object.entries(table.mountedWithUse ?? {})) {
      const running = declared.get(pkg);
      if (!running || !atLeast(running, since)) return undefined;
    }
  }
  const options = readOptions(instance.call.arguments[0], ts, instance.bindings, ctx, instance.file);

  let disabled = new Set<string>();
  let plugins: { api: string; package: string }[] = [];
  let rootOnly = false;
  switch (table.package) {
    case 'better-auth': {
      if (!options) return undefined;
      // better-call serves only under the base path it was given, and a base URL with a path of its own
      // replaces `basePath`. A mount anywhere else answers 404, so the routes are where the two agree.
      const configured = optionString(options, 'basePath', ts, ctx);
      if (configured === null) return undefined;
      let basePath = configured ?? table.basePath.default!;
      const baseURL = optionString(options, 'baseURL', ts, ctx);
      if (typeof baseURL === 'string') {
        const urlPath = urlPathname(baseURL);
        if (urlPath === undefined) return undefined;
        if (urlPath !== '/') basePath = urlPath;
      }
      base = normalizeBase(basePath);
      if (!under(base)) return undefined;
      // A base URL read from the environment (`BETTER_AUTH_URL`, an option that is not a literal) is taken
      // to be an origin, as the library documents it. A path in it would replace the base path, and a mount
      // strictly above the base path would then serve the routes under a path the map cannot read, so they
      // are emitted from the environment only for a mount at the base path.
      if (typeof baseURL !== 'string' && base !== mounted) return undefined;
      // The handler sees the whole URL, so a router mounted under a prefix moves the routes off the base path.
      if (mount.onRouter) rootOnly = true;
      const off = optionStrings(options, 'disabledPaths', ts, ctx);
      if (off === null) return undefined;
      disabled = new Set(off ?? []);
      const listed = optionPlugins(options, ts, ctx);
      if (listed === null) return undefined;
      plugins = listed;
      break;
    }
    case 'next-auth': {
      // `NextAuth(options)` is the handler in version 4 and returns `{ handlers }` from version 5 on.
      const running = declared.get('next-auth')!;
      if (match.handler.returns === 'handler') {
        // Version 4 reads the action from the catch-all parameter `nextauth`, wherever the route file is.
        if (!below(running, '5.0.0-0') || mount.catchAllParam !== 'nextauth') return undefined;
        // It reads a web `Request` (an App Router method export) only from 4.22.0; before that it reads
        // `req.query` and fails on every request.
        if (mount.request === 'web' && !atLeast(running, '4.22.0')) return undefined;
      } else {
        // Version 5 reads it from the path after `basePath`. A function of the request configures it lazily.
        if (!atLeast(running, '5.0.0-0') || !options) return undefined;
        const configured = optionString(options, 'basePath', ts, ctx);
        if (configured === null) return undefined;
        base = normalizeBase(configured ?? table.basePath.default!);
        if (!under(base)) return undefined;
        // With no `basePath`, the path of an `AUTH_URL` from the environment becomes it. As for better-auth,
        // the URL is taken to be an origin, which holds only for a mount at the base path.
        if (configured === undefined && base !== mounted) return undefined;
      }
      break;
    }
    case '@auth/express': {
      // `ExpressAuth` takes its base path from `req.baseUrl`, which only `use` sets to the mount path.
      if (!mount.viaUse) return undefined;
      break;
    }
    default:
      return undefined;
  }

  const relevant = new Set(Object.keys(table.versions));
  const allowed = (route: LibraryTableRoute) => {
    if (mount.methods && !mount.methods.has(route.method)) return false;
    if (disabled.has(route.path)) return false;
    for (const [pkg, since] of Object.entries(route.since ?? {})) {
      if (!relevant.has(pkg)) continue;
      const running = declared.get(pkg);
      if (!running || !atLeast(running, since)) return false;
    }
    if (route.whenOption !== undefined && !optionIsTrue(options, route.whenOption, ts, ctx)) return false;
    for (const [pkg, until] of Object.entries(route.until ?? {})) {
      if (!relevant.has(pkg)) continue;
      const running = declared.get(pkg);
      if (!running || !below(running, until)) return false;
    }
    return true;
  };
  const list: Listed[] = table.routes.filter((r) => allowed(r)).map((route) => ({ route }));
  for (const p of plugins) {
    const plugin = table.plugins?.find((x) => x.api === p.api && x.packages.includes(p.package));
    if (!plugin) continue;
    // A plugin from a package of its own (`@better-auth/api-key`) needs that package's version known too.
    const root = packageRoot(p.package);
    if (relevant.has(root) && !declared.has(root)) continue;
    for (const route of plugin.routes) if (allowed(route)) list.push({ route, plugin: plugin.api });
  }
  return { base, list, ...(rootOnly ? { rootOnly } : {}) };
}

function tableEndpoint(table: LibraryRouteTable, op: LibraryTableRoute, plugin: string | undefined, route: string, node: any): Omit<Endpoint, 'file'> {
  const inputs: InputField[] = [];
  if (op.query === 'whole') inputs.push(wholeNamespaceInput('get')!);
  else if (op.query) inputs.push(...withCoordinates(op.query.map((name) => ({ name })), 'query'));
  if (op.body === 'whole') inputs.push(wholeNamespaceInput('post')!);
  return {
    name: route,
    entryKind: 'library-route',
    method: op.method,
    route,
    ...(/(^|\/):/.test(route) ? { routeDynamic: true } : {}),
    libraryRoute: { package: table.package, api: table.api, operation: op.operation, ...(plugin ? { plugin } : {}) },
    ...spanOf(node),
    inputs,
    sinks: [],
    flows: [],
  };
}

/** The endpoint for a handler the map cannot read: the route is known, its inputs are not. */
export function handlerCallEndpoint(
  name: string,
  entryKind: 'route-handler' | 'route-registration',
  traced: Traced | undefined,
  node: any,
  ts: TsModule,
  extra: { method?: string; route?: string; registrar?: string; pathDynamic?: boolean },
): Omit<Endpoint, 'file'> {
  const origin = traced ? handlerOrigin(traced, ts) : {};
  const handlerCall: HandlerCall = {
    ...(origin.package ? { package: origin.package } : {}),
    ...(origin.api ? { api: origin.api } : {}),
    ...(extra.registrar ? { registrar: extra.registrar } : {}),
    ...(extra.registrar && extra.pathDynamic ? { pathDynamic: true as const } : {}),
  };
  return {
    name,
    entryKind,
    method: extra.method,
    route: extra.route,
    ...spanOf(node),
    inputs: [],
    sinks: [],
    flows: [],
    inputsResolved: false,
    handlerCall,
  };
}

// --- options --------------------------------------------------------------------

type OptionValue = { node: any; bindings: Bindings; file: string };

/**
 * An options object's properties by name. A spread of an object the map can read (a `const`, here or one
 * import away) contributes its properties in order; anything it cannot read makes the whole object unknown
 * (null), since it could set any option.
 */
function readOptions(node: any, ts: TsModule, bindings: Bindings, ctx: SinkContext, file: string, depth = 0): Map<string, OptionValue> | null {
  if (!node || depth > MAX_TRACE_DEPTH) return node === undefined && depth === 0 ? new Map() : null;
  const resolved = resolveObject(node, ts, bindings, ctx, file, depth);
  if (!resolved) return null;
  const out = new Map<string, OptionValue>();
  for (const p of resolved.node.properties) {
    if (ts.isSpreadAssignment(p)) {
      const inner = readOptions(p.expression, ts, resolved.bindings, ctx, resolved.file, depth + 1);
      if (!inner) return null;
      for (const [k, v] of inner) out.set(k, v);
    } else if (ts.isShorthandPropertyAssignment(p)) {
      out.set(p.name.text, { node: p.name, bindings: resolved.bindings, file: resolved.file });
    } else if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name))) {
      out.set(p.name.text, { node: ts.isPropertyAssignment(p) ? p.initializer : p, bindings: resolved.bindings, file: resolved.file });
    } else return null;
  }
  return out;
}

/** An object literal written in place or held by a `const` (here, or exported by a module one import away). */
function resolveObject(node: any, ts: TsModule, bindings: Bindings, ctx: SinkContext, file: string, depth: number): { node: any; bindings: Bindings; file: string } | undefined {
  let cur: { node: any; bindings: Bindings; file: string } | undefined = { node, bindings, file };
  for (let i = 0; cur && i + depth <= MAX_TRACE_DEPTH; i++) {
    const n = unwrap(cur.node, ts);
    if (n && ts.isObjectLiteralExpression(n)) return { node: n, bindings: cur.bindings, file: cur.file };
    if (!n || !ts.isIdentifier(n)) return undefined;
    const decl = declarationOf(n, ts);
    if (!decl) return undefined;
    if (isImportBinding(decl, ts)) {
      const spec: string | undefined = cur.bindings.resolve(n.text);
      const mod: Module | undefined = spec ? loadModule(ctx, cur.file, spec, ts) : undefined;
      if (!mod) return undefined;
      const exportName = cur.bindings.isPackageMember(n.text) ? (cur.bindings.exportNameOf(n.text) ?? n.text) : 'default';
      const found = findExport(mod, exportName, ts);
      cur = found && 'node' in found && found.path.length === 0 ? { node: found.node, bindings: mod.bindings, file: mod.file } : undefined;
      continue;
    }
    const owner = decl.parent;
    if (!owner || !ts.isVariableDeclaration(owner) || owner.name !== decl || !isConst(owner, ts)) return undefined;
    // An object written through anywhere in its file has no static value.
    if (isMutated(decl, ts)) return undefined;
    cur = { node: owner.initializer, bindings: cur.bindings, file: cur.file };
  }
  return undefined;
}

const mutated = new WeakMap<object, boolean>();
const OBJECT_WRITERS = new Set(['assign', 'defineProperty', 'defineProperties', 'setPrototypeOf']);
function isMutated(name: any, ts: TsModule): boolean {
  if (mutated.has(name)) return mutated.get(name)!;
  let found = false;
  const visit = (n: any) => {
    if (found) return;
    if (ts.isIdentifier(n) && n !== name && n.text === name.text && declarationOf(n, ts) === name) {
      const parent = n.parent;
      if (parent && (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === n) {
        const user = parent.parent;
        if (user && ts.isBinaryExpression(user) && user.left === parent
          && user.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && user.operatorToken.kind <= ts.SyntaxKind.LastAssignment) found = true;
        if (user && ts.isDeleteExpression(user)) found = true;
        // `opts.plugins.push(x)`: the array an option holds is written through too.
        if (user && ts.isPropertyAccessExpression(user) && user.expression === parent && ARRAY_MUTATORS.has(user.name.text)
          && user.parent && ts.isCallExpression(user.parent) && user.parent.expression === user) found = true;
      }
      if (parent && ts.isCallExpression(parent) && parent.arguments[0] === n && ts.isPropertyAccessExpression(parent.expression)
        && ts.isIdentifier(parent.expression.expression) && parent.expression.expression.text === 'Object'
        && OBJECT_WRITERS.has(parent.expression.name.text)) found = true;
    }
    ts.forEachChild(n, visit);
  };
  visit(name.getSourceFile());
  mutated.set(name, found);
  return found;
}

/** Whether an option, a dotted path through object literals, is the literal `true`. */
function optionIsTrue(options: Map<string, OptionValue> | null, path: string, ts: TsModule, ctx: SinkContext): boolean {
  const [key, ...rest] = path.split('.');
  const v = options?.get(key!);
  if (!v) return false;
  if (rest.length === 0) return unwrap(v.node, ts)?.kind === ts.SyntaxKind.TrueKeyword;
  return optionIsTrue(readOptions(v.node, ts, v.bindings, ctx, v.file, 1), rest.join('.'), ts, ctx);
}

/** A string option: its value, undefined when absent, or null when present but not a literal. */
function optionString(options: Map<string, OptionValue>, key: string, ts: TsModule, ctx: SinkContext): string | undefined | null {
  const v = options.get(key);
  if (!v) return undefined;
  const text = staticString(v.node, ts, v.bindings, ctx, v.file);
  return text === undefined ? null : text;
}

/** A list of string literals, undefined when absent, or null when present but not all literals. */
function optionStrings(options: Map<string, OptionValue>, key: string, ts: TsModule, ctx: SinkContext): string[] | undefined | null {
  const v = options.get(key);
  if (!v) return undefined;
  const arr = resolveArray(v, ts, ctx);
  if (!arr) return null;
  const out: string[] = [];
  for (const el of arr.node.elements) {
    const text = staticString(el, ts, arr.bindings, ctx, arr.file);
    if (text === undefined) return null;
    out.push(text);
  }
  return out;
}

/**
 * The plugins a literal `plugins: [...]` lists, by the module and export each factory call names. An element
 * that is not such a call adds nothing the map knows of. Null when the list itself is not a literal.
 */
function optionPlugins(options: Map<string, OptionValue>, ts: TsModule, ctx: SinkContext): { api: string; package: string }[] | null {
  const v = options.get('plugins');
  if (!v) return [];
  const arr = resolveArray(v, ts, ctx);
  if (!arr) return null;
  const out: { api: string; package: string }[] = [];
  for (const el of arr.node.elements) {
    const call = unwrap(el, ts);
    if (!call || !ts.isCallExpression(call)) continue;
    const c = calleeOf(call, ts, arr.bindings);
    if (c.package && c.api) out.push({ package: c.package, api: c.api });
  }
  return out;
}

/** An array literal with no spread or hole, written in place or held by a `const` the map can read. */
function resolveArray(v: OptionValue, ts: TsModule, ctx: SinkContext): { node: any; bindings: Bindings; file: string } | undefined {
  let cur: OptionValue | undefined = v;
  for (let i = 0; cur && i <= MAX_TRACE_DEPTH; i++) {
    const n = unwrap(cur.node, ts);
    if (n && ts.isArrayLiteralExpression(n)) {
      return n.elements.some((e: any) => ts.isSpreadElement(e) || ts.isOmittedExpression(e)) ? undefined : { node: n, bindings: cur.bindings, file: cur.file };
    }
    if (!n || !ts.isIdentifier(n)) return undefined;
    const decl = declarationOf(n, ts);
    if (!decl) return undefined;
    if (isImportBinding(decl, ts)) {
      const spec: string | undefined = cur.bindings.resolve(n.text);
      const mod: Module | undefined = spec ? loadModule(ctx, cur.file, spec, ts) : undefined;
      if (!mod) return undefined;
      const exportName = cur.bindings.isPackageMember(n.text) ? (cur.bindings.exportNameOf(n.text) ?? n.text) : 'default';
      const found = findExport(mod, exportName, ts);
      cur = found && 'node' in found && found.path.length === 0 ? { node: found.node, bindings: mod.bindings, file: mod.file } : undefined;
      continue;
    }
    const owner = decl.parent;
    if (!owner || !ts.isVariableDeclaration(owner) || owner.name !== decl || !isConst(owner, ts) || isMutatedArray(decl, ts)) return undefined;
    cur = { node: owner.initializer, bindings: cur.bindings, file: cur.file };
  }
  return undefined;
}

function isMutatedArray(name: any, ts: TsModule): boolean {
  if (isMutated(name, ts)) return true;
  let found = false;
  const visit = (n: any) => {
    if (found) return;
    if (ts.isIdentifier(n) && n !== name && n.text === name.text && declarationOf(n, ts) === name) {
      const parent = n.parent;
      if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === n && ARRAY_MUTATORS.has(parent.name.text)) found = true;
    }
    ts.forEachChild(n, visit);
  };
  visit(name.getSourceFile());
  return found;
}

function urlPathname(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.pathname.replace(/\/+$/, '') || '/';
  } catch {
    return undefined;
  }
}

/** A base path as a prefix: a leading slash, no trailing one, and `''` for the root. */
function normalizeBase(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  if (trimmed === '') return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

// --- mount points ---------------------------------------------------------------

// A trailing wildcard in the router's syntax: Express 4 and Fastify `/*`, Express 5 `/*name` or `/{*name}`,
// koa-router `/(.*)`.
const TRAILING_WILDCARD = /\/(?:\*[A-Za-z0-9_]*|\{\*[A-Za-z0-9_]+\}|\(\.\*\))$/;
const PATTERN_CHARS = /[:*?(){}+[\]]/;

/**
 * The static prefix a registration path serves a route table under. A route method needs a trailing
 * wildcard to reach the routes beneath it; `use` matches by prefix already. Undefined when the path has a
 * parameter or pattern anywhere else.
 */
export function registrationPrefix(path: string, viaUse: boolean): string | undefined {
  const wildcard = TRAILING_WILDCARD.exec(path);
  const head = wildcard ? path.slice(0, wildcard.index) : path;
  if (!wildcard && !viaUse) return undefined;
  if (PATTERN_CHARS.test(head)) return undefined;
  return head === '' || head.startsWith('/') ? head : undefined;
}

/** `ExpressAuth` reads its base path from `req.baseUrl` and the first route parameter: only a plain path or `<path>/*` leaves that the mount path. */
export function expressAuthPrefix(path: string): string | undefined {
  const head = path.endsWith('/*') ? path.slice(0, -2) : path;
  return PATTERN_CHARS.test(head) || !(head === '' || head.startsWith('/')) ? undefined : head;
}

// --- versions -------------------------------------------------------------------

/** The package a module specifier belongs to: `better-auth/plugins` → `better-auth`. */
function packageRoot(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

/**
 * The versions the app can be running of each package the table was read for, keyed by package. Undefined
 * when the table's own package has no known versions, or when the versions of any package are not all
 * inside the range the table was read from: below the lowest, or at or past the next breaking release
 * after the highest. Another package with no known versions is left out.
 */
function declaredVersions(table: LibraryRouteTable, ctx: SinkContext): Map<string, Admitted> | undefined {
  const out = new Map<string, Admitted>();
  for (const [pkg, [low, high]] of Object.entries(table.versions)) {
    const running = versionsOf(pkg, ctx.file, ctx.graph);
    if (!running) {
      if (pkg === table.package) return undefined;
      continue;
    }
    if (!inside(running, low, ceilingAfter(high, table.breaking))) return undefined;
    out.set(pkg, running);
  }
  return out;
}
