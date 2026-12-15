import type { TsModule } from './types.js';
import type { Bindings } from './bindings.js';
import { isFnLike } from './ast.js';
import { declarationOf, isGlobal, isModuleLevelBinding } from './scope.js';
import { ROUTE_REGISTER } from './routes.js';

// --- router mount prefixes -----------------------------------------------------
// `router.get('/preview', …)` in routes.js, mounted by `app.use('/api', router)` in server.js, serves
// `/api/preview`. Mapping it as `/preview` is worse than leaving the route out: a rule scoped to that path
// never matches live traffic. Mounts are resolved statically, in the same file or across a relative
// import, for Express routers and sub-apps (`express.Router()`, `express()`), Koa routers
// (`new Router({ prefix })`, mounted with `router.routes()`) and Hono sub-apps (`app.route('/api', sub)`,
// `.basePath('/api')`).
//
// A prefix is applied only when every step back to an app is understood. A tracked router whose mount
// path is unknown has no resolved route coordinate. Other receivers retain their registration path.

export const MAX_MOUNT_PREFIXES = 5;

export type RouterKind = 'express' | 'koa' | 'hono' | 'fastify' | 'app';

export interface ModuleRef {
  specifier: string;
  /** The export holding it: `default` for the module object. */
  exportName: string;
}

export interface MountChild {
  /** A router declared at the top level of the mounting file. */
  local?: string;
  /** Or one imported from a relative module. */
  specifier?: string;
  exportName?: string;
  /** The named function is called (`createAdmin()`): the child is the router it returns. */
  call?: boolean;
}

/** What a mount's path argument says. */
export type MountPrefix =
  | { kind: 'none' } // no path argument: mounted at the receiver's root
  | { kind: 'paths'; paths: string[] }
  | { kind: 'unknown' } // computed at runtime, a RegExp, a parameter
  | { kind: 'ref'; ref: ModuleRef }; // imported: a path constant, or the first router/middleware

export interface Mount {
  receiver: string;
  prefix: MountPrefix;
  children: MountChild[];
  /** With a `ref` prefix: the first argument as a router, in case it is not a path. */
  first?: MountChild;
}

export interface MountFacts {
  /** `koa` marks an app on Koa (`new Koa()`, `koa(feathers())`), whose handlers take Koa's context. */
  routers: Map<string, { kind: RouterKind; ownPrefix: string | null; koa?: true }>;
  /** export name (`default` included) → local name */
  exports: Map<string, string>;
  /** Top-level constants holding a path or a list of paths, by local name. */
  constants: Map<string, string[]>;
  /** Locals whose value is a function rather than a mount path. */
  functions: Set<string>;
  /** Route receivers imported from a relative module (`const app = require('./app')`), by local name. */
  importedReceivers: Map<string, ModuleRef>;
  mounts: Mount[];
  /** Top-level functions that build and return a router (`function createAdmin() { …; return app }`): function → router. */
  factories: Map<string, string>;
}

// Registration calls that return the router they were called on, so a chain of them stays on one router.
// Anything else in a chain (`.basePath('/api')`, a member such as `app.locals.router`) is another object.
const SELF_RETURNING = new Set([...ROUTE_REGISTER, 'route']);

function isSelfReturningCall(n: any, ts: TsModule): boolean {
  return ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && SELF_RETURNING.has(n.expression.name.text);
}

// Every call in `app.get(…).get(…)…` asks for the same base: remember it per node so a long chain stays linear.
const chainBases = new WeakMap<object, any>();
const receiverNames = new WeakMap<object, string>();

function chainBase(expr: any, ts: TsModule): any {
  const walked: any[] = [];
  let cur = expr;
  while (cur && isSelfReturningCall(cur, ts) && !chainBases.has(cur)) {
    walked.push(cur);
    cur = cur.expression.expression;
  }
  const base = cur && chainBases.has(cur) ? chainBases.get(cur) : cur;
  for (const node of walked) chainBases.set(node, base);
  return base;
}

/** The identifier a registration chain hangs off: `router` in `router.route('/x').get(h)`. */
export function baseIdentifierNode(expr: any, ts: TsModule): any | undefined {
  const base = chainBase(expr, ts);
  return base && ts.isIdentifier(base) ? base : undefined;
}

/**
 * The receiver a registration is made on, by name; `#unknown` when it cannot be traced. A chain off a
 * constructor (`const app = new Hono().route('/api', api)`) is the router its declaration holds.
 */
export function chainReceiver(expr: any, ts: TsModule): string {
  const base = chainBase(expr, ts);
  if (!base) return '#unknown';
  if (ts.isIdentifier(base)) return receiverName(base, ts);
  let name = receiverNames.get(base);
  if (name === undefined) receiverNames.set(base, name = chainDeclarationName(base, ts));
  return name;
}

/** The variable a chain built off a call (`new Hono().get(…)`) is assigned to, or `#unknown`. */
function chainDeclarationName(base: any, ts: TsModule): string {
  let cur = base;
  while (cur.parent && ts.isPropertyAccessExpression(cur.parent) && cur.parent.expression === cur
    && cur.parent.parent && cur.parent.parent.expression === cur.parent && isSelfReturningCall(cur.parent.parent, ts)) {
    cur = cur.parent.parent;
  }
  const decl = cur.parent;
  return decl && ts.isVariableDeclaration(decl) && decl.initializer === cur && ts.isIdentifier(decl.name)
    ? receiverName(decl.name, ts)
    : '#unknown';
}

/**
 * Nested receivers use their declaration's position so independent scopes cannot share mount facts.
 */
export function receiverName(id: any, ts: TsModule): string {
  const known = receiverNames.get(id);
  if (known !== undefined) return known;
  const name: string = isModuleLevelBinding(id, ts) ? id.text : `${id.text}#${declarationOf(id, ts)?.pos}`;
  receiverNames.set(id, name);
  return name;
}

function prefixOption(options: any, ts: TsModule): string | null {
  if (!options) return '';
  if (!ts.isObjectLiteralExpression(options)) return null;
  let prefix: string | null = '';
  for (const property of options.properties) {
    const name = property.name;
    if (!name || ts.isComputedPropertyName(name)) return null;
    if (name.text === 'prefix') {
      prefix = ts.isPropertyAssignment(property) && ts.isStringLiteralLike(property.initializer)
        ? property.initializer.text
        : null;
    }
  }
  return prefix;
}

function fastifyPluginInstance(plugin: any, ts: TsModule): any {
  if (plugin && ts.isIdentifier(plugin)) {
    const declaration = declarationOf(plugin, ts)?.parent;
    if (declaration && ts.isFunctionDeclaration(declaration)) return declaration.parameters[0]?.name;
    plugin = declaration && ts.isVariableDeclaration(declaration) && (declaration.parent.flags & ts.NodeFlags.Const) !== 0
      ? declaration.initializer : undefined;
  }
  return plugin && isFnLike(plugin, ts) ? plugin.parameters[0]?.name : undefined;
}

function stringList(node: any, ts: TsModule): string[] | undefined {
  if (!node) return undefined;
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isArrayLiteralExpression(node) && node.elements.length > 0 && node.elements.every((e: any) => ts.isStringLiteralLike(e))) {
    return node.elements.map((e: any) => e.text);
  }
  return undefined;
}

/** What a router- or app-creating initializer makes, if it makes one. */
function routerOf(init: any, ts: TsModule, bindings: Bindings): { kind: RouterKind; ownPrefix: string | null; koa?: true } | undefined {
  if (!init) return undefined;
  // `.basePath('/api')` on a Hono app.
  if (ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression) && init.expression.name.text === 'basePath') {
    const inner = routerOf(init.expression.expression, ts, bindings);
    const arg = init.arguments[0];
    if (inner?.kind !== 'hono') return undefined;
    const ownPrefix = inner.ownPrefix !== null && arg && ts.isStringLiteralLike(arg)
      ? joinPath(inner.ownPrefix, arg.text)
      : null;
    return { kind: 'hono', ownPrefix };
  }
  const callee = ts.isCallExpression(init) || ts.isNewExpression(init) ? init.expression : undefined;
  if (!callee) return undefined;
  const from = (name: string) => bindings.resolve(name);
  if (ts.isCallExpression(init)) {
    // express.Router() / Router() from express.
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'Router' && ts.isIdentifier(callee.expression) && from(callee.expression.text) === 'express') {
      return { kind: 'express', ownPrefix: '' };
    }
    if (ts.isIdentifier(callee) && callee.text === 'Router' && from('Router') === 'express') return { kind: 'express', ownPrefix: '' };
    // express() and Fastify(): an app, the root when nothing mounts it.
    if (ts.isIdentifier(callee) && isModuleLevelBinding(callee, ts)) {
      const spec = from(callee.text);
      const member = bindings.isPackageMember(callee.text);
      if ((spec === 'express' && !member) || (spec === 'fastify' && (!member || (bindings.exportNameOf(callee.text) ?? callee.text) === 'fastify'))) {
        return { kind: spec === 'fastify' ? 'fastify' : 'app', ownPrefix: '' };
      }
    }
    // A Feathers app on its Express or Koa transport: `express(feathers())`, `koa(feathers())`.
    if (ts.isIdentifier(callee) && isModuleLevelBinding(callee, ts)) {
      const spec = from(callee.text);
      const exported = bindings.isPackageMember(callee.text) ? (bindings.exportNameOf(callee.text) ?? callee.text) : 'default';
      if ((spec === '@feathersjs/express' && exported === 'default') || (spec === '@feathersjs/koa' && ['default', 'koa'].includes(exported))) {
        return { kind: 'app', ownPrefix: '', ...(spec === '@feathersjs/koa' ? { koa: true as const } : {}) };
      }
    }
    if (ts.isCallExpression(callee) && isGlobal(callee.expression, 'require', ts) && callee.arguments.length === 1) {
      const specifier = callee.arguments[0];
      if (specifier && ts.isStringLiteralLike(specifier) && ['express', 'fastify'].includes(specifier.text)) {
        return { kind: specifier.text === 'fastify' ? 'fastify' : 'app', ownPrefix: '' };
      }
    }
    return undefined;
  }
  // new Router({ prefix }) from @koa/router or koa-router; new Koa(); new Hono().
  if (ts.isIdentifier(callee)) {
    const spec = from(callee.text);
    if (spec === '@koa/router' || spec === 'koa-router') return { kind: 'koa', ownPrefix: prefixOption(init.arguments?.[0], ts) };
    if (spec === 'koa') return { kind: 'app', ownPrefix: '', koa: true };
    if (spec === 'hono' && callee.text === 'Hono') return { kind: 'hono', ownPrefix: '' };
  }
  return undefined;
}

/** The module an identifier is imported from, and which export. */
function importRef(name: string, bindings: Bindings): ModuleRef | undefined {
  const spec = bindings.resolve(name);
  // Bare specifiers too: a path alias (`@/routes`) is local source, and a package resolves to no file.
  if (!spec) return undefined;
  return { specifier: spec, exportName: bindings.isPackageMember(name) ? (bindings.exportNameOf(name) ?? name) : 'default' };
}

/** The top-level function a `return` belongs to: a declaration, or a `const` holding a function. */
function factoryName(node: any, ts: TsModule): string | undefined {
  let cur = node.parent;
  while (cur && !ts.isFunctionLike(cur)) cur = cur.parent;
  if (!cur) return undefined;
  if (ts.isFunctionDeclaration(cur) && cur.name && ts.isSourceFile(cur.parent)) return cur.name.text;
  const decl = cur.parent;
  if (decl && ts.isVariableDeclaration(decl) && decl.initializer === cur && ts.isIdentifier(decl.name)
    && isModuleLevelBinding(decl.name, ts)) return decl.name.text;
  return undefined;
}

/** The router a mount argument names: `router`, `api.router`, `require('./r')`, `router.routes()`. */
function mountChild(arg: any, ts: TsModule, bindings: Bindings, routers: Map<string, unknown>): MountChild | undefined {
  let cur = arg;
  // Koa: `router.routes()` / `router.middleware()`.
  if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression) && ['routes', 'middleware'].includes(cur.expression.name.text)) {
    cur = cur.expression.expression;
  }
  if (ts.isIdentifier(cur)) {
    const name = receiverName(cur, ts);
    if (routers.has(name)) return { local: name };
    return importRef(cur.text, bindings);
  }
  // `routes.users` off an imported module object.
  if (ts.isPropertyAccessExpression(cur) && ts.isIdentifier(cur.expression)) {
    const spec = bindings.resolve(cur.expression.text);
    if (spec && !bindings.isPackageMember(cur.expression.text)) return { specifier: spec, exportName: cur.name.text };
    return undefined;
  }
  // `createAdmin()`: a function that may build and return a router.
  if (ts.isCallExpression(cur) && ts.isIdentifier(cur.expression) && cur.expression.text !== 'require') {
    // A function of this module first: bindings can attribute a wrapper around `express()` to the package.
    const decl = declarationOf(cur.expression, ts)?.parent;
    const local = decl && (ts.isFunctionDeclaration(decl)
      || (ts.isVariableDeclaration(decl) && decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))));
    if (local) {
      const topLevel = ts.isFunctionDeclaration(decl) ? ts.isSourceFile(decl.parent) : isModuleLevelBinding(cur.expression, ts);
      return topLevel ? { local: cur.expression.text, call: true } : undefined;
    }
    const ref = importRef(cur.expression.text, bindings);
    return ref ? { ...ref, call: true } : undefined;
  }
  // `require('./routes')` inline.
  if (ts.isCallExpression(cur) && ts.isIdentifier(cur.expression) && cur.expression.text === 'require') {
    const a = cur.arguments[0];
    if (a && ts.isStringLiteralLike(a) && a.text.startsWith('.')) return { specifier: a.text, exportName: 'default' };
  }
  return undefined;
}

/**
 * What a mount's first argument says about its path, when more arguments follow it. A middleware or a
 * router is `none`; anything this cannot read is `unknown`, never `none`, so it can't pass for a root mount.
 */
function mountPrefix(arg: any, ts: TsModule, bindings: Bindings, routers: Map<string, unknown>): MountPrefix {
  const paths = stringList(arg, ts);
  if (paths) return { kind: 'paths', paths };
  if (ts.isFunctionExpression(arg) || ts.isArrowFunction(arg)) return { kind: 'none' };

  if (ts.isIdentifier(arg)) {
    if (routers.has(receiverName(arg, ts))) return { kind: 'none' };
    const ref = importRef(arg.text, bindings);
    if (ref) return { kind: 'ref', ref };
    const decl = declarationOf(arg, ts);
    const owner = decl?.parent;
    if (owner && ts.isFunctionDeclaration(owner)) return { kind: 'none' };
    if (owner && ts.isVariableDeclaration(owner) && owner.name === decl) {
      const init = owner.initializer;
      if ((owner.parent.flags & ts.NodeFlags.Const) !== 0) {
        const constant = stringList(init, ts);
        if (constant) return { kind: 'paths', paths: constant };
        if (init && (ts.isFunctionExpression(init) || ts.isArrowFunction(init))) return { kind: 'none' };
      }
    }
    return { kind: 'unknown' }; // `process.env.BASE || '/x'`, a parameter, an undeclared global
  }

  if (ts.isCallExpression(arg)) {
    if (ts.isIdentifier(arg.expression) && arg.expression.text === 'require') {
      const a = arg.arguments[0];
      if (a && ts.isStringLiteralLike(a) && a.text.startsWith('.')) return { kind: 'ref', ref: { specifier: a.text, exportName: 'default' } };
    }
    return { kind: 'unknown' }; // a call can return either a path or middleware
  }

  // `routes.prefix` off an imported module: a path constant or a router, decided once its module is read.
  if (ts.isPropertyAccessExpression(arg) && ts.isIdentifier(arg.expression)) {
    const spec = bindings.resolve(arg.expression.text);
    if (spec && !bindings.isPackageMember(arg.expression.text)) {
      return { kind: 'ref', ref: { specifier: spec, exportName: arg.name.text } };
    }
  }
  return { kind: 'unknown' }; // a template, a concatenation, `config.prefix`, a RegExp
}

export function collectMountFacts(sf: any, ts: TsModule, bindings: Bindings): MountFacts {
  const routers = new Map<string, { kind: RouterKind; ownPrefix: string | null; koa?: true }>();
  const exports = new Map<string, string>();
  const constants = new Map<string, string[]>();
  const importedReceivers = new Map<string, ModuleRef>();
  const functions = new Set<string>();
  const mounts: Mount[] = [];
  const factories = new Map<string, string>();
  const isExported = (n: any) => Boolean(n.modifiers?.some((m: any) => m.kind === ts.SyntaxKind.ExportKeyword));

  // Imported paths and middleware can only be resolved through module-level declarations.
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && st.body) functions.add(st.name.text);
    if (!ts.isVariableStatement(st)) continue;
    const immutable = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || !d.initializer) continue;
      if (!immutable) continue;
      const constant = stringList(d.initializer, ts);
      if (constant) constants.set(d.name.text, constant);
      if (ts.isFunctionExpression(d.initializer) || ts.isArrowFunction(d.initializer)) functions.add(d.name.text);
    }
  }

  for (const st of sf.statements) {
    if (ts.isVariableStatement(st) && isExported(st)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) exports.set(d.name.text, d.name.text);
    } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && isExported(st) && st.name) {
      const isDefault = st.modifiers?.some((m: any) => m.kind === ts.SyntaxKind.DefaultKeyword);
      exports.set(isDefault ? 'default' : st.name.text, st.name.text);
    } else if (ts.isExportAssignment(st) && !st.isExportEquals && ts.isIdentifier(st.expression)) {
      exports.set('default', st.expression.text);
    } else if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) exports.set(el.name.text, (el.propertyName ?? el.name).text);
    } else if (ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression) && st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const { left, right } = st.expression;
      if (!ts.isPropertyAccessExpression(left)) continue;
      const target = left.expression;
      const isModuleExports = ts.isIdentifier(target) && target.text === 'module' && left.name.text === 'exports';
      const isNamedExport = (ts.isIdentifier(target) && target.text === 'exports')
        || (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression) && target.expression.text === 'module' && target.name.text === 'exports');
      const name = isModuleExports ? 'default' : isNamedExport ? left.name.text : undefined;
      if (name === undefined) continue;
      if (ts.isIdentifier(right)) exports.set(name, right.text);
      else if (isModuleExports && ts.isObjectLiteralExpression(right)) {
        // `module.exports = { app, api: router }`: each member is a named export, as a bundler or
        // `const { api } = require(…)` sees it.
        for (const p of right.properties) {
          if (ts.isShorthandPropertyAssignment(p)) exports.set(p.name.text, p.name.text);
          else if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && ts.isIdentifier(p.initializer)) exports.set(p.name.text, p.initializer.text);
          else if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) {
            const constant = stringList(p.initializer, ts);
            if (constant) {
              exports.set(p.name.text, `#export:${p.name.text}`);
              constants.set(`#export:${p.name.text}`, constant);
            }
          }
        }
      } else {
        // An export with no name of its own: a function (middleware) or a literal path.
        const local = `#export:${name}`;
        exports.set(name, local);
        const constant = stringList(right, ts);
        if (constant) constants.set(local, constant);
        if (ts.isFunctionExpression(right) || ts.isArrowFunction(right)) functions.add(local);
      }
    }
  }

  const walk = (n: any) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const method = n.expression.name.text;
      const recvId = baseIdentifierNode(n.expression.expression, ts);
      if (recvId) {
        const ref = importRef(recvId.text, bindings);
        if (ref && receiverName(recvId, ts) === recvId.text) importedReceivers.set(recvId.text, ref);
      }
      if (recvId && method === 'register' && routers.get(receiverName(recvId, ts))?.kind === 'fastify') {
        const [plugin, options] = n.arguments;
        const instance = fastifyPluginInstance(plugin, ts);
        if (instance && ts.isIdentifier(instance)) {
          const child = receiverName(instance, ts);
          const path = prefixOption(options, ts);
          routers.set(child, { kind: 'fastify', ownPrefix: '' });
          mounts.push({
            receiver: receiverName(recvId, ts),
            prefix: path !== null && (path === '' || path.startsWith('/')) ? { kind: 'paths', paths: [path] } : { kind: 'unknown' },
            children: [{ local: child }],
          });
        }
      }
      // Koa's `router.prefix('/api')` re-prefixes every route on the router, wherever it is called.
      if (recvId && method === 'prefix' && routers.get(receiverName(recvId, ts))?.kind === 'koa') {
        routers.set(receiverName(recvId, ts), { kind: 'koa', ownPrefix: null });
      }
      // A mount off a receiver that cannot be traced (`this.app`, `express()`) still mounts its children,
      // under `#unknown`, which has no prefix: they must not pass for unmounted root apps.
      if (['use', 'route'].includes(method)) {
        const args = [...n.arguments];
        const receiver = chainReceiver(n.expression.expression, ts);
        // Only a first argument followed by more can be a path.
        let prefix: MountPrefix = args.length >= 2 ? mountPrefix(args[0], ts, bindings, routers) : { kind: 'none' };
        if (prefix.kind === 'paths' && !prefix.paths.every((p) => p === '' || p.startsWith('/'))) prefix = { kind: 'unknown' };
        // `.route('/x', sub)` is a Hono mount only with a second argument; Express's one-argument
        // `.route('/x')` starts a chain and is handled where the routes are read.
        const isMount = method === 'use' || prefix.kind !== 'none';
        if (isMount) {
          const rest = prefix.kind === 'none' ? args : args.slice(1);
          const children = rest.map((a) => mountChild(a, ts, bindings, routers)).filter((c): c is MountChild => c !== undefined);
          const first = prefix.kind === 'ref' ? mountChild(args[0], ts, bindings, routers) : undefined;
          if (children.length > 0 || first) mounts.push({ receiver, prefix, children, ...(first ? { first } : {}) });
        }
      }
    }
    // A router built inside a top-level function and returned from it: mounted wherever the function is called.
    if (ts.isReturnStatement(n) && n.expression && ts.isIdentifier(n.expression) && routers.has(receiverName(n.expression, ts))) {
      const name = factoryName(n, ts);
      if (name) factories.set(name, receiverName(n.expression, ts));
    }
    ts.forEachChild(n, walk);
  };
  // Collect constructors before mounts so registration order within a file does not affect resolution.
  const collectRouters = (n: any) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const router = routerOf(chainBase(n.initializer, ts), ts, bindings);
      if (router) routers.set(receiverName(n.name, ts), router);
    }
    ts.forEachChild(n, collectRouters);
  };
  collectRouters(sf);
  walk(sf);

  return { routers, exports, constants, functions, importedReceivers, mounts, factories };
}

export function joinPath(prefix: string, route: string): string {
  const head = prefix.replace(/\/+$/, '');
  const tail = route === '/' ? '' : route.startsWith('/') ? route : `/${route}`;
  return `${head}${tail}` || '/';
}

/**
 * Every prefix a router's routes are served under. `['']` for a root app; null when the router's mount
 * point could not be established; undefined for receivers with no mount facts.
 */
export function createMountResolver(
  facts: Map<string, MountFacts>,
  resolveLocal: (fromFile: string, specifier: string) => string | undefined,
  /** Facts for a module the walk did not parse (no route or mount in it): a path constant, an exported router. */
  load: (file: string) => MountFacts | undefined = () => undefined,
): (file: string, receiver: string) => string[] | null | undefined {
  const loaded = new Map<string, MountFacts | undefined>();
  const factsOf = (file: string): MountFacts | undefined => {
    const known = facts.get(file);
    if (known) return known;
    if (!loaded.has(file)) loaded.set(file, load(file));
    return loaded.get(file);
  };
  const key = (file: string, local: string) => `${file}\u0000${local}`;
  const split = (k: string): [string, string] => {
    const i = k.indexOf('\u0000');
    return [k.slice(0, i), k.slice(i + 1)];
  };
  /** The file and local name a module ref lands on, when that module was read and exports it. */
  const target = (from: string, ref: ModuleRef): [string, string] | undefined => {
    const file = resolveLocal(from, ref.specifier);
    const local = file ? factsOf(file)?.exports.get(ref.exportName) : undefined;
    return file && local ? [file, local] : undefined;
  };
  const childKey = (from: string, child: MountChild): string | undefined => {
    const t: [string, string] | undefined = child.local
      ? [from, child.local]
      : child.specifier ? target(from, { specifier: child.specifier, exportName: child.exportName ?? 'default' }) : undefined;
    if (!t || !child.call) return t ? key(...t) : undefined;
    // `createAdmin()`: the router that function returns.
    const router = factsOf(t[0])?.factories.get(t[1]);
    return router ? key(t[0], router) : undefined;
  };

  // child key → mounts into it, each with the paths it adds (null: unknown)
  const incoming = new Map<string, { parent: string; paths: string[] | null }[]>();
  const edge = (child: string | undefined, parent: string, paths: string[] | null) => {
    if (!child) return;
    const list = incoming.get(child) ?? [];
    list.push({ parent, paths });
    incoming.set(child, list);
  };
  for (const [file, f] of facts) {
    for (const m of f.mounts) {
      const parent = key(file, m.receiver);
      let paths: string[] | null;
      let firstIsChild = false;
      switch (m.prefix.kind) {
        case 'none': paths = ['']; break;
        case 'paths': paths = m.prefix.paths; break;
        case 'unknown': paths = null; break;
        case 'ref': {
          const t = target(file, m.prefix.ref);
          const targetFacts = t ? factsOf(t[0]) : undefined;
          const constant = t ? targetFacts?.constants.get(t[1]) : undefined;
          if (constant) paths = constant.every((p) => p === '' || p.startsWith('/')) ? constant : null;
          else if (t && (targetFacts?.routers.has(t[1]) || targetFacts?.functions.has(t[1]))) {
            paths = [''];
            firstIsChild = targetFacts?.routers.has(t[1]) ?? false;
          } else paths = null;
        }
      }
      for (const child of m.children) edge(childKey(file, child), parent, paths);
      if (m.first) edge(childKey(file, m.first), parent, firstIsChild ? [''] : null);
    }
  }

  const memo = new Map<string, string[] | null | undefined>();
  const resolvePrefixes = (k: string, depth: number): string[] | null | undefined => {
    if (depth > 8) return null;
    const [file, local] = split(k);
    const f = factsOf(file);
    const router = f?.routers.get(local);
    const edges = incoming.get(k) ?? [];

    if (router === undefined && edges.length === 0) {
      // An app or router imported from another module: its prefixes are that one's.
      const ref = f?.importedReceivers.get(local);
      const t = ref ? target(file, ref) : undefined;
      return t ? prefixes(key(...t), depth + 1) : undefined;
    }
    if (router?.ownPrefix === null) return null;
    const own = router?.ownPrefix ?? '';
    if (edges.length === 0) {
      // An Express or Koa router serves nothing until mounted; an app, or a Hono app, unmounted is the root.
      return router!.kind === 'express' || router!.kind === 'koa' ? null : [own];
    }
    const out = new Set<string>();
    for (const e of edges) {
      if (e.paths === null) return null;
      const parents = prefixes(e.parent, depth + 1);
      if (!parents) return null;
      for (const p of parents) {
        for (const path of e.paths) {
          // Keep one extra prefix so the caller can report truncated route inventory.
          if (out.size > MAX_MOUNT_PREFIXES) break;
          const prefix = joinPath(joinPath(p, path), own || '/');
          out.add(prefix === '/' ? '' : prefix);
        }
      }
    }
    return [...out];
  };
  const prefixes = (k: string, depth: number): string[] | null | undefined => {
    const cacheKey = `${depth}:${k}`;
    if (!memo.has(cacheKey)) memo.set(cacheKey, resolvePrefixes(k, depth));
    return memo.get(cacheKey);
  };

  return (file, receiver) => prefixes(key(file, receiver), 0);
}
