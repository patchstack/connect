import type { TsModule } from './types.js';
import type { Bindings } from './bindings.js';
import { declarationOf } from './scope.js';

// --- router mount prefixes -----------------------------------------------------
// `router.get('/preview', …)` in routes.js, mounted by `app.use('/api', router)` in server.js, serves
// `/api/preview`. Mapping it as `/preview` is worse than leaving the route out: a rule scoped to that path
// never matches live traffic. Mounts are resolved statically, in the same file or across a relative
// import, for Express routers (`express.Router()`), Koa routers (`new Router({ prefix })`, mounted with
// `router.routes()`) and Hono sub-apps (`app.route('/api', sub)`, `.basePath('/api')`).
//
// A route on an Express or Koa router that is never seen being mounted has an UNKNOWN prefix: its route is
// left as written and counted, so a reader knows it may be missing a prefix.

export type RouterKind = 'express' | 'koa' | 'hono';

export interface MountChild {
  /** A router declared in the mounting file. */
  local?: string;
  /** Or one imported from a relative module: the export holding it (`default` for the module object). */
  specifier?: string;
  exportName?: string;
}

export interface MountFacts {
  routers: Map<string, { kind: RouterKind; ownPrefix: string }>;
  /** export name (`default` included) → local name */
  exports: Map<string, string>;
  /** `prefix` is null when the mount path is computed at runtime: the routes under it have an unknown prefix. */
  mounts: { receiver: string; prefix: string | null; child: MountChild }[];
}

/** The identifier a member/call chain hangs off: `router` in `router.route('/x').get(h)`. */
export function baseIdentifier(expr: any, ts: TsModule): string | undefined {
  let cur = expr;
  while (cur && (ts.isPropertyAccessExpression(cur) || ts.isCallExpression(cur))) cur = cur.expression;
  return cur && ts.isIdentifier(cur) ? cur.text : undefined;
}

function stringProp(obj: any, name: string, ts: TsModule): string | undefined {
  if (!obj || !ts.isObjectLiteralExpression(obj)) return undefined;
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p) && p.name && ts.isIdentifier(p.name) && p.name.text === name && ts.isStringLiteralLike(p.initializer)) {
      return p.initializer.text;
    }
  }
  return undefined;
}

/** What a router-creating initializer makes, if it makes one. */
function routerOf(init: any, ts: TsModule, bindings: Bindings): { kind: RouterKind; ownPrefix: string } | undefined {
  if (!init) return undefined;
  // `.basePath('/api')` on a Hono app.
  if (ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression) && init.expression.name.text === 'basePath') {
    const inner = routerOf(init.expression.expression, ts, bindings);
    const arg = init.arguments[0];
    if (inner?.kind === 'hono' && arg && ts.isStringLiteralLike(arg)) return { kind: 'hono', ownPrefix: joinPath(inner.ownPrefix, arg.text) };
    return inner;
  }
  const callee = ts.isCallExpression(init) || ts.isNewExpression(init) ? init.expression : undefined;
  if (!callee) return undefined;
  const from = (name: string) => bindings.resolve(name);
  // express.Router() / Router() from express.
  if (ts.isCallExpression(init)) {
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'Router' && ts.isIdentifier(callee.expression) && from(callee.expression.text) === 'express') {
      return { kind: 'express', ownPrefix: '' };
    }
    if (ts.isIdentifier(callee) && callee.text === 'Router' && from('Router') === 'express') return { kind: 'express', ownPrefix: '' };
    return undefined;
  }
  // new Router({ prefix }) from @koa/router or koa-router; new Hono().
  if (ts.isIdentifier(callee)) {
    const spec = from(callee.text);
    if (spec === '@koa/router' || spec === 'koa-router') return { kind: 'koa', ownPrefix: stringProp(init.arguments?.[0], 'prefix', ts) ?? '' };
    if (spec === 'hono' && callee.text === 'Hono') return { kind: 'hono', ownPrefix: '' };
  }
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
    if (routers.has(cur.text)) return { local: cur.text };
    const spec = bindings.resolve(cur.text);
    if (spec?.startsWith('.')) {
      return { specifier: spec, exportName: bindings.isPackageMember(cur.text) ? (bindings.exportNameOf(cur.text) ?? cur.text) : 'default' };
    }
    return undefined;
  }
  // `routes.users` off an imported module object.
  if (ts.isPropertyAccessExpression(cur) && ts.isIdentifier(cur.expression)) {
    const spec = bindings.resolve(cur.expression.text);
    if (spec?.startsWith('.') && !bindings.isPackageMember(cur.expression.text)) return { specifier: spec, exportName: cur.name.text };
    return undefined;
  }
  // `require('./routes')` inline.
  if (ts.isCallExpression(cur) && ts.isIdentifier(cur.expression) && cur.expression.text === 'require') {
    const a = cur.arguments[0];
    if (a && ts.isStringLiteralLike(a) && a.text.startsWith('.')) return { specifier: a.text, exportName: 'default' };
  }
  return undefined;
}

export function collectMountFacts(sf: any, ts: TsModule, bindings: Bindings): MountFacts {
  const routers = new Map<string, { kind: RouterKind; ownPrefix: string }>();
  const exports = new Map<string, string>();
  const mounts: MountFacts['mounts'] = [];
  const isExported = (n: any) => Boolean(n.modifiers?.some((m: any) => m.kind === ts.SyntaxKind.ExportKeyword));

  // Routers first (top level or nested), so mounts below can tell a local router from anything else.
  const findRouters = (n: any) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const r = routerOf(n.initializer, ts, bindings);
      if (r) routers.set(n.name.text, r);
    }
    ts.forEachChild(n, findRouters);
  };
  findRouters(sf);

  for (const st of sf.statements) {
    if (ts.isVariableStatement(st) && isExported(st)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) exports.set(d.name.text, d.name.text);
    } else if (ts.isExportAssignment(st) && !st.isExportEquals && ts.isIdentifier(st.expression)) {
      exports.set('default', st.expression.text);
    } else if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) exports.set(el.name.text, (el.propertyName ?? el.name).text);
    } else if (ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression) && st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const { left, right } = st.expression;
      if (!ts.isIdentifier(right) || !ts.isPropertyAccessExpression(left)) continue;
      const target = left.expression;
      if (ts.isIdentifier(target) && target.text === 'module' && left.name.text === 'exports') exports.set('default', right.text);
      else if ((ts.isIdentifier(target) && target.text === 'exports')
        || (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression) && target.expression.text === 'module' && target.name.text === 'exports')) {
        exports.set(left.name.text, right.text);
      }
    }
  }

  const findMounts = (n: any) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ['use', 'route'].includes(n.expression.name.text)) {
      const receiver = ts.isIdentifier(n.expression.expression) ? n.expression.expression.text : undefined;
      const args = n.arguments;
      const first = args[0];
      // Only a first argument followed by more can be a path, and not when it is itself a router.
      let path = args.length >= 2 ? mountPath(first, ts) : undefined;
      if (path === null && mountChild(first, ts, bindings, routers)) path = undefined;
      const prefixed = path !== undefined;
      const prefix: string | null = path === undefined ? '' : path;
      // `.route('/x', sub)` is a Hono mount only with a second argument; Express's one-argument
      // `.route('/x')` starts a chain and is handled where the routes are read.
      const isMount = n.expression.name.text === 'use' || (prefixed && args.length >= 2);
      if (receiver && isMount && (prefix === null || prefix === '' || prefix.startsWith('/'))) {
        for (const arg of args.slice(prefixed ? 1 : 0)) {
          const child = mountChild(arg, ts, bindings, routers);
          if (child) mounts.push({ receiver, prefix, child });
        }
      }
    }
    ts.forEachChild(n, findMounts);
  };
  findMounts(sf);

  return { routers, exports, mounts };
}

/**
 * The path a mount's first argument gives: a string, a const holding one, null for one computed at
 * runtime (a template, a concatenation, `process.env.BASE`, `config.prefix`), undefined when the first
 * argument is not a path at all (a middleware or the router itself).
 */
function mountPath(arg: any, ts: TsModule): string | null | undefined {
  if (!arg) return undefined;
  if (ts.isStringLiteralLike(arg)) return arg.text;
  if (ts.isTemplateExpression(arg) || (ts.isBinaryExpression(arg) && arg.operatorToken.kind === ts.SyntaxKind.PlusToken)) return null;
  if (ts.isPropertyAccessExpression(arg) || ts.isElementAccessExpression(arg)) {
    // `api.router` off an imported module is a router, decided by the caller; a read off anything else
    // (`process.env.BASE`, `config.prefix`) is a computed path.
    return null;
  }
  if (ts.isIdentifier(arg)) {
    const decl = declarationOf(arg, ts);
    const owner = decl && ts.isVariableDeclaration(decl) ? decl : decl?.parent;
    if (owner && ts.isVariableDeclaration(owner) && owner.initializer) {
      if (ts.isStringLiteralLike(owner.initializer)) return owner.initializer.text;
      if (ts.isTemplateExpression(owner.initializer) || ts.isPropertyAccessExpression(owner.initializer)) return null;
    }
  }
  return undefined;
}

export function joinPath(prefix: string, route: string): string {
  const head = prefix.replace(/\/+$/, '');
  const tail = route === '/' ? '' : route.startsWith('/') ? route : `/${route}`;
  return `${head}${tail}` || '/';
}

/**
 * Every prefix a router's routes are served under, outermost first. `['']` for a root app; null when the
 * router's mount point could not be established.
 */
export function createMountResolver(
  facts: Map<string, MountFacts>,
  resolveLocal: (fromFile: string, specifier: string) => string | undefined,
): (file: string, receiver: string) => string[] | null {
  // child key → mounts into it
  const incoming = new Map<string, { parent: string; prefix: string | null }[]>();
  const key = (file: string, local: string) => `${file}#${local}`;
  for (const [file, f] of facts) {
    for (const m of f.mounts) {
      let childKey: string | undefined;
      if (m.child.local) childKey = key(file, m.child.local);
      else if (m.child.specifier) {
        const target = resolveLocal(file, m.child.specifier);
        const local = target ? facts.get(target)?.exports.get(m.child.exportName ?? 'default') : undefined;
        if (target && local) childKey = key(target, local);
      }
      if (!childKey) continue;
      const list = incoming.get(childKey) ?? [];
      list.push({ parent: key(file, m.receiver), prefix: m.prefix });
      incoming.set(childKey, list);
    }
  }

  const routerOfKey = (k: string) => {
    const i = k.lastIndexOf('#');
    return facts.get(k.slice(0, i))?.routers.get(k.slice(i + 1));
  };

  const prefixes = (k: string, depth: number): string[] | null => {
    if (depth > 8) return null;
    const own = routerOfKey(k)?.ownPrefix ?? '';
    const edges = incoming.get(k) ?? [];
    if (edges.length === 0) {
      const kind = routerOfKey(k)?.kind;
      // An Express or Koa router only serves anything once mounted; not seeing the mount means not knowing.
      // Koa's mount carries no prefix (`app.use(router.routes())`), so its own `prefix` is the whole story
      // only when the mount was seen; an unmounted Hono app is the root app.
      if (kind === 'express' || kind === 'koa') return null;
      return [own];
    }
    const out: string[] = [];
    for (const edge of edges) {
      if (edge.prefix === null) return null;
      const parents = prefixes(edge.parent, depth + 1);
      if (parents === null) return null;
      for (const p of parents) out.push(joinPath(joinPath(p, edge.prefix), own === '' ? '/' : own));
    }
    return [...new Set(out.map((p) => (p === '/' ? '' : p)))];
  };

  return (file, receiver) => prefixes(key(file, receiver), 0);
}
