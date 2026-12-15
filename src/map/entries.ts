import type { Endpoint, Sink, TsModule } from './types.js';
import { hasExport, isFnLike, methodFromObjectArg, spanOf, unwindChain } from './ast.js';
import type { Bindings } from './bindings.js';
import { catchAllRoute, functionNameFromPath, isPagesApiFile, isRoutePath, ROUTE_REGISTER, routeFromChain, routeFromFilePath, routeObject, servesMethodExportsOnly } from './routes.js';
import { boundIdentifiers, declarationOf } from './scope.js';
import { withCoordinates } from './coordinates.js';
import { inputsFromHandler, inputsFromValidator } from './inputs.js';
import { sinksFrom, type LocalSinks, type SinkContext } from './sinks.js';
import { linkedFlows } from './flows.js';
import { collectInvocations } from './invocations.js';
import { resolveHandlerArg, type HandlerFn, type HandlerImport } from './handler-refs.js';
import { chainReceiver } from './mounts.js';
import { libraryRoutes } from './library-routes.js';
import { handlerCallEndpoint, handlerOrigin, isMiddlewareFactory, isMountHandler, rootOnlyRoutes, tableRoutes, traceHandler, traceModuleExport, type HandlerMount, type Traced } from './library-handlers.js';

/**
 * The router or app each route registration was made on, by the identifier it hangs off (`router` in
 * `router.get(…)`), so its mount prefix can be applied once every file has been read. Never serialized.
 */
export const endpointReceiver = new WeakMap<object, string>();

/** A route whose handler lives in another module: resolved after the walk, in that module's own context. */
export interface PendingHandlerRef extends HandlerImport {
  method?: string;
  route: string;
  receiver?: string;
  /** A route file's method export (`export { handler as GET }`), rather than a route registration. */
  routeHandler?: { routeDynamic?: boolean };
}

/** A route file's method export, or a Pages Router default export, whose handler is not a function written in place. */
interface MethodExport {
  /** The exported method; undefined for a default export, which serves every method. */
  method?: string;
  node: any;
  /** The exported expression, or the module and export it is re-exported from. */
  expr?: any;
  reexport?: { specifier: string; exportName: string };
}

export interface HandlerDiscovery {
  pending: PendingHandlerRef[];
  unresolved: number;
  loadWrapper(ref: HandlerImport): HandlerFn | undefined;
}

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

// --- entry-point recognizers -----------------------------------------------
export function extractFromFile(
  sf: any,
  ts: TsModule,
  localSinks: LocalSinks,
  bindings: Bindings,
  ctx: SinkContext,
  handlerDiscovery: HandlerDiscovery,
  /** The routers and apps this file creates, by receiver name (`MountFacts.routers`). */
  routers: ReadonlyMap<string, { kind: string; koa?: true }> = new Map(),
): Omit<Endpoint, 'file'>[] {
  const out: Omit<Endpoint, 'file'>[] = [];
  const isServerActionsFile = fileHasUseServer(sf, ts);
  const pagesApi = isPagesApiFile(ctx.owner);
  const routeReceiver = (expression: any) => chainReceiver(expression, ts);
  const remember = (ep: Omit<Endpoint, 'file'>, receiver: string) => {
    endpointReceiver.set(ep, receiver);
    out.push(ep);
  };
  const methodExports: MethodExport[] = [];
  // A handler a library call built, mounted on a router: the mount is an endpoint, and a route table's
  // routes are emitted under it when they can be established.
  const mountLibraryHandler = (traced: Traced, node: any, route: string, method: string | undefined, viaUse: boolean, receiver: string) => {
    // Express routers and apps hand a handler Node's request and response. A Fastify, Koa or Hono route
    // hands it the framework's own objects, and a router made elsewhere could be any of these.
    const router = routers.get(receiver);
    const request = router && !router.koa && (router.kind === 'express' || router.kind === 'app') ? 'node' : 'other';
    const mount: HandlerMount = { registrationPath: route, viaUse, onRouter: true, request, ...(method ? { methods: new Set([method]) } : {}) };
    const table = tableRoutes(traced, mount, node, ts, ctx);
    remember(handlerCallEndpoint(route, 'route-registration', traced, node, ts, {
      method,
      route,
      registrar: table?.registrar,
      pathDynamic: table !== undefined && table.endpoints === undefined,
    }), receiver);
    for (const ep of table?.endpoints ?? []) {
      if (table?.rootOnly) rootOnlyRoutes.add(ep);
      remember(ep, receiver);
    }
  };

  const visit = (node: any) => {
    if (ts.isVariableStatement(node) && hasExport(node, ts)) {
      for (const decl of node.declarationList.declarations) {
        // (1) TanStack Start: `export const NAME = createServerFn({method}).inputValidator(fn).handler(fn)`
        if (decl.initializer && ts.isCallExpression(decl.initializer)) {
          const chain = unwindChain(decl.initializer, ts);
          if (chain.baseName === 'createServerFn' && ts.isIdentifier(decl.name)) {
            const validatorCall = chain.calls['inputValidator'] ?? chain.calls['validator'];
            const inputs = withCoordinates(inputsFromValidator(validatorCall, ts, bindings), 'server-fn-data');
            const handlerFn = chain.calls['handler']?.arguments?.[0];
            const sinks = sinksFrom(handlerFn, ts, localSinks, bindings, ctx);
            const handlerBody = handlerFn && isFnLike(handlerFn, ts) ? handlerFn.body : undefined;
            const ep: Omit<Endpoint, 'file'> = {
              name: decl.name.text,
              entryKind: 'server-fn',
              method: methodFromObjectArg(chain.baseCall, ts),
              ...spanOf(decl),
              inputs,
              sinks,
              ...linkedFlows(handlerBody, handlerFn?.parameters, inputs, sinks, ts, handlerInvocations(handlerBody, ts, bindings, ctx)),
            };
            // Honesty marker: a validator EXISTS but couldn't be read — inputs are unknown, not "none".
            if (validatorCall && inputs.length === 0) ep.inputsResolved = false;
            out.push(ep);
            continue;
          }
        }
        // (2b) `export const POST = (req) => …` route handler, or a `'use server'` action arrow.
        if (ts.isIdentifier(decl.name) && decl.initializer && isFnLike(decl.initializer, ts)) {
          if (HTTP_METHODS.has(decl.name.text)) {
            out.push(handlerEntry(decl.name.text, decl.name.text, decl.initializer.parameters, decl.initializer.body, ts, localSinks, bindings, ctx, spanOf(decl)));
          } else if (isServerActionsFile) {
            out.push(handlerEntry(decl.name.text, 'server-action', decl.initializer.parameters, decl.initializer.body, ts, localSinks, bindings, ctx, spanOf(decl)));
          }
        } else if (ts.isIdentifier(decl.name) && decl.initializer && HTTP_METHODS.has(decl.name.text)) {
          // (2e) `export const GET = handler`, `export const GET = createHandler(config)`.
          methodExports.push({ method: decl.name.text, node: decl, expr: decl.initializer });
        } else if (ts.isObjectBindingPattern(decl.name) && decl.initializer) {
          // (2e) `export const { GET, POST } = toHandler(x)`, `export const { handlers: { GET, POST } } = lib(config)`.
          for (const id of boundIdentifiers(decl.name, ts)) {
            if (HTTP_METHODS.has(id.text)) methodExports.push({ method: id.text, node: decl, expr: id });
          }
        }
      }
    }

    // (2e) `export { handler as GET, handler as POST }`, `export { GET, POST } from './auth'`.
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const el of node.exportClause.elements) {
        if (el.isTypeOnly || !HTTP_METHODS.has(el.name.text)) continue;
        const local = el.propertyName ?? el.name;
        if (!node.moduleSpecifier) methodExports.push({ method: el.name.text, node: el, expr: local });
        else if (ts.isStringLiteralLike(node.moduleSpecifier)) {
          methodExports.push({ method: el.name.text, node: el, reexport: { specifier: node.moduleSpecifier.text, exportName: local.text } });
        }
      }
    }

    // (2a) Route handlers / server actions declared as functions.
    if (ts.isFunctionDeclaration(node) && node.name && hasExport(node, ts)) {
      if (HTTP_METHODS.has(node.name.text)) {
        out.push(handlerEntry(node.name.text, node.name.text, node.parameters, node.body, ts, localSinks, bindings, ctx, spanOf(node)));
      } else if (isServerActionsFile || hasUseServerDirective(node, ts)) {
        out.push(handlerEntry(node.name.text, 'server-action', node.parameters, node.body, ts, localSinks, bindings, ctx, spanOf(node)));
      }
    }

    // (2d) Next.js Pages Router: the default export of a `pages/api/**` file handles that route, whether
    // declared in place or exported by name (`export default handler`).
    if (pagesApi) {
      const handler = defaultExportedHandler(node, ts);
      if (handler) {
        out.push(handlerEntry(handler.name ?? 'default', 'default-export', handler.fn.parameters, handler.fn.body, ts, localSinks, bindings, ctx, spanOf(handler.fn)));
      } else if (ts.isExportAssignment(node) && !node.isExportEquals && !servesMethodExportsOnly(ctx.owner)) {
        // `export default NextAuth(options)`, `export default toNodeHandler(auth.handler)`.
        methodExports.push({ node, expr: node.expression });
      }
    }

    // (2c) Deno / WinterCG function entry: `Deno.serve(handler)` or `serve(handler)` — Supabase Edge
    // Functions, Base44 backend functions, Deno workers. These platforms have no router and no route
    // file: one handler per module, invoked by the function's NAME, so the endpoint's identity comes
    // from the file location. Without this recognizer such a project maps to nothing at all.
    if (ts.isCallExpression(node)) {
      const c = node.expression;
      const denoServe = ts.isPropertyAccessExpression(c) && c.name.text === 'serve' &&
        ts.isIdentifier(c.expression) && c.expression.text === 'Deno';
      const bareServe = ts.isIdentifier(c) && c.text === 'serve';
      if (denoServe || bareServe) {
        const handler = node.arguments.find((a: any) => isFnLike(a, ts));
        if (handler) {
          out.push(handlerEntry(functionNameFromPath(ctx.file) ?? 'serve', 'edge-function', handler.parameters, handler.body, ts, localSinks, bindings, ctx, spanOf(node)));
        }
      }
    }

    // (4) Routes a library registers itself: `serve(router, Model)`, a Feathers `app.use('/x', service)`.
    if (ts.isCallExpression(node)) {
      const registered = libraryRoutes(node, ts, bindings, ctx);
      if (registered) for (const ep of registered.endpoints) remember(ep, registered.receiver);
    }

    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const mname = node.expression.name.text;
      // (3a) Route registrations: `app.post('/path', …, handler)` (Express/Fastify/Hono/Koa) and the
      // chained `router.route('/x').get(handler)` idiom (path lives on the inner `.route()` call).
      if (ROUTE_REGISTER.has(mname)) {
        const args = node.arguments;
        const first = args[0];
        const fromChain = !(first && ts.isStringLiteralLike(first));
        const route = fromChain ? routeFromChain(node.expression.expression, ts) : first.text;
        const handler = args[args.length - 1];
        // `use`/`all` register handlers but are not HTTP methods — leave method undefined.
        const method = HTTP_METHODS.has(mname.toUpperCase()) ? mname.toUpperCase() : undefined;
        if (route !== undefined && isRoutePath(route) && handler && isFnLike(handler, ts)) {
          remember(handlerEntry(route, 'route-registration', handler.parameters, handler.body, ts, localSinks, bindings, ctx, {
            method,
            route,
            ...spanOf(node),
          }), routeReceiver(node.expression.expression));
        } else if (route !== undefined && isRoutePath(route) && handler && (args.length >= 2 || (fromChain && args.length >= 1)) && mname !== 'use') {
          // `use` with a reference is a mount or a middleware, not a route handler: see mounts.ts.
          // Passed by reference: `app.get('/x', getUser)`, `router.post('/y', ctrl.create)`.
          const resolved = resolveHandlerArg(handler, ts, bindings, handlerDiscovery.loadWrapper);
          if (resolved && 'fn' in resolved) {
            remember(handlerEntry(route, 'route-registration', resolved.fn.parameters, resolved.fn.body, ts, localSinks, bindings, ctx, {
              method,
              route,
              ...spanOf(node),
            }), routeReceiver(node.expression.expression));
          } else {
            // A handler a library call built: `app.all('/api/auth/*', toNodeHandler(auth))`. One the app builds
            // itself (a local factory, a `bind`) is an untraced handler and gets no endpoint. `.get`/`.post`
            // with a path and a package call is also how HTTP clients are called (`axios.post('/login',
            // qs.stringify(body))`), so a handler outside the catalogue counts only on a router or app this file
            // creates. Middleware in the last place (`app.post('/y', express.json())`) handles nothing.
            const traced = resolved ? undefined : traceHandler(handler, ts, bindings, ctx);
            const receiver = routeReceiver(node.expression.expression);
            if (resolved) {
              handlerDiscovery.pending.push({ ...resolved.ref, method, route, receiver });
            } else if (traced && traced.kind !== 'fn' && isMiddlewareFactory(traced, ts)) {
              // Not an endpoint, and not an untraced handler either.
            } else if (traced && traced.kind !== 'fn' && handlerOrigin(traced, ts).package !== undefined
              && (routers.has(receiver) || isMountHandler(traced, ts, ctx))) {
              mountLibraryHandler(traced, node, route, method, false, receiver);
            } else handlerDiscovery.unresolved++;
          }
        } else if (mname === 'use' && !fromChain && route !== undefined && isRoutePath(route) && args.length >= 2 && handler && !isFnLike(handler, ts)) {
          // A library handler mounted at a path: `app.use('/trpc', createExpressMiddleware(opts))`. Any other
          // call is middleware as far as the map can tell.
          const traced = traceHandler(handler, ts, bindings, ctx);
          if (traced && isMountHandler(traced, ts, ctx)) {
            mountLibraryHandler(traced, node, route, undefined, true, routeReceiver(node.expression.expression));
          }
        }
      }
      // (3b) Fastify object form: `app.route({ method, url, handler })` — one endpoint per method.
      if (mname === 'route') {
        const arg = node.arguments[0];
        if (arg && ts.isObjectLiteralExpression(arg)) {
          const reg = routeObject(arg, ts);
          if (reg.url && isRoutePath(reg.url) && reg.handler) {
            const receiver = routeReceiver(node.expression.expression);
            for (const m of reg.methods.length ? reg.methods : [undefined]) {
              remember(handlerEntry(reg.url, 'route-registration', reg.handler.parameters, reg.handler.body, ts, localSinks, bindings, ctx, { method: m, route: reg.url, ...spanOf(node) }), receiver);
            }
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(sf);
  out.push(...methodExportEntries(methodExports, ts, localSinks, bindings, ctx, handlerDiscovery));
  return out;
}

/**
 * The endpoints of a route file's method exports whose handler is not a function written in place. A
 * function found by following the export is analysed like any handler; anything else is a handler a call
 * built (`handlerCall`), with the file's route and no flows. When that call is a route table's handler, the
 * table's routes under the file's catch-all are emitted too, once per handler, for the methods exported.
 */
function methodExportEntries(
  exports: MethodExport[],
  ts: TsModule,
  localSinks: LocalSinks,
  bindings: Bindings,
  ctx: SinkContext,
  handlerDiscovery: HandlerDiscovery,
): Omit<Endpoint, 'file'>[] {
  // Only a route file's exports are served: a module that a route file re-exports from is not a route itself.
  const fileRoute = routeFromFilePath(ctx.owner);
  if (exports.length === 0 || fileRoute.route === undefined) return [];
  const out: Omit<Endpoint, 'file'>[] = [];
  const built: { me: MethodExport; traced: Traced | undefined }[] = [];
  for (const me of exports) {
    let traced: Traced | undefined;
    let ref: HandlerImport | undefined;
    if (me.reexport) {
      traced = traceModuleExport(me.reexport.specifier, me.reexport.exportName, ts, ctx);
      ref = me.reexport;
    } else {
      const resolved = resolveHandlerArg(me.expr, ts, bindings, handlerDiscovery.loadWrapper);
      if (resolved && 'fn' in resolved) {
        out.push(handlerEntry(me.method ?? 'default', me.method ?? 'default-export', resolved.fn.parameters, resolved.fn.body, ts, localSinks, bindings, ctx, spanOf(me.node)));
        continue;
      }
      traced = traceHandler(me.expr, ts, bindings, ctx);
      if (resolved) ref = resolved.ref;
    }
    if (traced?.kind === 'fn') {
      if (traced.local) {
        out.push(handlerEntry(me.method ?? 'default', me.method ?? 'default-export', traced.fn.parameters, traced.fn.body, ts, localSinks, bindings, ctx, spanOf(me.node)));
        continue;
      }
      // A function in another module is read there, with that module's imports.
      if (ref) {
        handlerDiscovery.pending.push({ ...ref, method: me.method, route: fileRoute.route, routeHandler: fileRoute.dynamic ? { routeDynamic: true } : {} });
        continue;
      }
      traced = undefined;
    }
    built.push({ me, traced });
  }

  // One route table per handler call, for every method exported from it.
  const tables = new Map<any, { traced: Traced; methods?: Set<string>; node: any }>();
  for (const { me, traced } of built) {
    if (traced?.kind !== 'call') continue;
    const group = tables.get(traced.call) ?? { traced, methods: new Set<string>(), node: me.node };
    if (me.method === undefined) group.methods = undefined;
    else group.methods?.add(me.method);
    tables.set(traced.call, group);
  }
  const catchAll = catchAllRoute(ctx.owner);
  const registrars = new Map<any, { registrar: string; pathDynamic: boolean }>();
  for (const [call, group] of tables) {
    const mount: HandlerMount = {
      // App Router method exports are handed a web `Request`; a Pages Router API route's default export, Node's.
      request: group.methods !== undefined && !isPagesApiFile(ctx.owner) ? 'web' : 'node',
      ...(catchAll ? { prefix: catchAll.prefix, catchAllParam: catchAll.param } : {}),
      ...(group.methods ? { methods: group.methods } : {}),
    };
    const table = tableRoutes(group.traced, mount, group.node, ts, ctx);
    if (!table) continue;
    registrars.set(call, { registrar: table.registrar, pathDynamic: table.endpoints === undefined });
    out.push(...(table.endpoints ?? []));
  }
  for (const { me, traced } of built) {
    const reg = traced?.kind === 'call' ? registrars.get(traced.call) : undefined;
    out.push(handlerCallEndpoint(me.method ?? 'default', 'route-handler', traced, me.node, ts, {
      method: me.method,
      registrar: reg?.registrar,
      pathDynamic: reg?.pathDynamic,
    }));
  }
  return out;
}

/**
 * The endpoint for a handler found in another module. Everything about the handler (inputs, sinks, flows)
 * is read in ITS file, with its imports, so sink coordinates point at the lines that make the calls.
 */
export function referencedHandlerEntry(
  ref: PendingHandlerRef,
  fn: HandlerFn,
  ts: TsModule,
  localSinks: LocalSinks,
  bindings: Bindings,
  ctx: SinkContext,
): Omit<Endpoint, 'file'> {
  if (ref.routeHandler) {
    // A route file's method export: the route is the route file's, wherever the function is written.
    const ep = handlerEntry(ref.method ?? 'default', ref.method ?? 'default-export', fn.parameters, fn.body, ts, localSinks, bindings, ctx, {
      method: ref.method,
      route: ref.route,
      ...spanOf(fn),
    });
    if (ref.routeHandler.routeDynamic) ep.routeDynamic = true;
    return ep;
  }
  return handlerEntry(ref.route, 'route-registration', fn.parameters, fn.body, ts, localSinks, bindings, ctx, {
    method: ref.method,
    route: ref.route,
    ...spanOf(fn),
  });
}

/** The function a module's default export names, when it is one: `export default function`, `export default fn`. */
function defaultExportedHandler(node: any, ts: TsModule): { name?: string; fn: any } | undefined {
  const isDefault = (n: any) => Boolean(n.modifiers?.some((m: any) => m.kind === ts.SyntaxKind.DefaultKeyword));
  if (ts.isFunctionDeclaration(node) && hasExport(node, ts) && isDefault(node) && node.body) return { name: node.name?.text, fn: node };
  if (!ts.isExportAssignment(node) || node.isExportEquals) return undefined;
  const target = node.expression;
  if (isFnLike(target, ts)) return { fn: target };
  if (!ts.isIdentifier(target)) return undefined;
  const declaration = declarationOf(target, ts);
  const owner = declaration?.parent;
  if (owner && ts.isFunctionDeclaration(owner) && owner.body) return { name: target.text, fn: owner };
  if (owner && ts.isVariableDeclaration(owner) && owner.initializer && isFnLike(owner.initializer, ts)) return { name: target.text, fn: owner.initializer };
  return undefined;
}

// Next server actions: a `'use server'` directive at the top of a module (whole file) or a function body.
function fileHasUseServer(sf: any, ts: TsModule): boolean {
  const first = sf.statements?.[0];
  return Boolean(first && ts.isExpressionStatement(first) && ts.isStringLiteralLike(first.expression) && first.expression.text === 'use server');
}
function hasUseServerDirective(fn: any, ts: TsModule): boolean {
  const first = fn.body?.statements?.[0];
  return Boolean(first && ts.isExpressionStatement(first) && ts.isStringLiteralLike(first.expression) && first.expression.text === 'use server');
}

function handlerInvocations(body: any, ts: TsModule, bindings: Bindings, ctx: SinkContext) {
  const sf = body?.getSourceFile?.();
  return sf ? collectInvocations(sf, ts, bindings, ctx, body).invocations : [];
}

function handlerEntry(
  name: string,
  kindLabel: string,
  params: any,
  body: any,
  ts: TsModule,
  localSinks: LocalSinks,
  bindings: Bindings,
  ctx: SinkContext,
  extra: { method?: string; route?: string; line?: number; start?: number; end?: number } = {},
): Omit<Endpoint, 'file'> {
  const entryKind = kindLabel === 'route-registration' || kindLabel === 'server-action' || kindLabel === 'edge-function'
    ? kindLabel
    : 'route-handler';
  // A server action receives its payload as the first argument; a route handler receives a Request.
  const payloadStyle = kindLabel === 'server-action';
  const { inputs, schemaUnresolved } = inputsFromHandler(params, body, ts, bindings, {
    payloadParam: payloadStyle,
    validatorSource: payloadStyle ? 'server-fn-data' : 'json-body',
  });
  const sinks = sinksFrom({ body, parameters: params, isSyntheticBody: true }, ts, localSinks, bindings, ctx);
  return {
    name,
    entryKind,
    method: extra.method ?? (HTTP_METHODS.has(name) ? name : undefined),
    route: extra.route,
    line: extra.line,
    start: extra.start,
    end: extra.end,
    inputs,
    sinks,
    ...linkedFlows(body, params, inputs, sinks, ts, handlerInvocations(body, ts, bindings, ctx)),
    // The handler validates its request with a schema declared in another module: its fields are unknown.
    ...(schemaUnresolved ? { inputsResolved: false as const } : {}),
  };
}
