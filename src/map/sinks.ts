import { createHash } from 'node:crypto';
import type { ArgumentRole, CandidateFamily, Sink, SinkKind, TsModule } from './types.js';
import { PACKAGE_SINK_MODELS as MODEL_TABLE, type PackageSinkModel } from './capabilities.js';
import {
  isFnLike,
  isShadowedByEnclosingBinding,
  isUninvokedFunctionDeclaration,
  localCallIdentifiers,
  opCallOf,
  rootIdentifier,
  spanOf,
} from './ast.js';
import { npmPackageOf, type Bindings } from './bindings.js';
import { declarationOf } from './scope.js';

// Read through the record type, where the per-record optional fields are declared.
const PACKAGE_SINK_MODELS: readonly PackageSinkModel[] = MODEL_TABLE;

const DB_OPS = new Set(['insert', 'update', 'delete', 'select', 'upsert', 'rpc']);
const PRISMA_OPS = new Set(['create', 'createMany', 'update', 'updateMany', 'delete', 'deleteMany', 'upsert', 'findFirst', 'findUnique', 'findMany', 'count', 'aggregate']);
const FS_CALLS = /^(readFile|writeFile|readFileSync|writeFileSync|appendFile|createReadStream|createWriteStream|unlink|rm|rmSync|mkdir|readdir|stat|open)$/;
const EXEC_CALLS = /^(exec|execSync|spawn|spawnSync|execFile|execFileSync|fork)$/;
const HTTP_CALLS = /^(fetch|got|request)$/;
const HTTP_MEMBER_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'request']);
// When a sink's base can't be traced precisely, infer its package from the file's imports of a known
// provider for that sink kind (a file almost always uses one db/http client).
const DB_PACKAGES = ['@supabase/supabase-js', '@prisma/client', 'drizzle-orm', 'knex', 'kysely', 'pg', 'mysql2', 'mysql', 'sequelize', 'typeorm', 'mongoose', 'better-sqlite3'];
// Drivers that are not in the inference list above but do establish a database API when a receiver
// resolves to them. Extend deliberately: this list is what separates "a package we can trace" from
// "a package that proves a DB API", and admitting the wrong one produces a false SQL-injection rule.
const MORE_DB_PACKAGES = ['postgres', 'mssql', 'tedious', 'oracledb', 'sqlite3', 'mongodb', 'ioredis',
  '@planetscale/database', '@neondatabase/serverless', '@libsql/client', '@vercel/postgres', 'slonik', 'sql.js'];
/**
 * Does `pkg` establish a DATABASE api? Package provenance is not API provenance: `.query()` is a generic
 * method name, and an `@apollo/client` (or any HTTP-ish client) instance resolves to a real package while
 * having nothing to do with SQL. Without this gate, `client.query(req.body.sql)` compiled a precise
 * SQL-injection candidate for a GraphQL call — a rule that blocks legitimate traffic and mitigates nothing.
 * Subpath imports count (`drizzle-orm/node-postgres`).
 */
const isDbPackage = (pkg: string) =>
  DB_PACKAGES.includes(pkg) || MORE_DB_PACKAGES.includes(pkg) ||
  [...DB_PACKAGES, ...MORE_DB_PACKAGES].some((p) => pkg.startsWith(p + '/'));
const HTTP_PACKAGES = ['axios', 'got', 'node-fetch', 'undici', 'superagent', 'ky'];
const isHttpPackage = (pkg: string) => HTTP_PACKAGES.includes(pkg) || pkg === 'node:http' || pkg === 'node:https';
// A filesystem/process API is not only a node: builtin — these wrappers expose the same sinks, and
// requiring a match keeps recognition tied to a RESOLVED import rather than to a method name.
const FS_PACKAGES = ['fs-extra', 'graceful-fs', 'memfs'];
const isFsPackage = (pkg: string) => /^node:fs(\/promises)?$/.test(pkg) || FS_PACKAGES.includes(pkg);
const EXEC_PACKAGES = ['execa', 'cross-spawn', 'shelljs', 'zx'];
const isExecPackage = (pkg: string) => pkg === 'node:child_process' || EXEC_PACKAGES.includes(pkg);
// Deserialization that EXECUTES what it decodes, which makes it an `eval` sink rather than a parsing
// step. `node-serialize`'s `unserialize` invokes an embedded `$$ND_FUNC$$` IIFE, so a request body
// reaching it is remote code execution (CVE-2017-5941).
//
// Kept to APIs actually verified to execute, not every deserializer: `JSON.parse` does not execute, and
// a serializer like `serialize-javascript` has an output-side flaw, not this one. Recognizing a package
// here is a claim that untrusted input reaching this call runs code, and a wrong claim aims a rule at
// something that is not the vulnerability.
//
// Only records without a `receiver`: those name how their API is reached (vm2's `run` is a method of a
// constructed VM, never an export), and `modeledSink` holds them to it.
const deserializeModel = (pkg: string, api: string) => PACKAGE_SINK_MODELS.find(
  (model) => model.receiver === undefined && model.sinkKind === 'eval' && model.package === pkg && model.api === api,
);

/**
 * Which sink families this package can produce, per the recognizer tables above — i.e. what the map is
 * even *able* to see about it. Empty for the vast majority of npm: a package with no recognizer can still
 * be imported and called, we just have no model of its API, so no flow into it will ever be reported.
 * Exposed so the import inventory can say that out loud rather than let a consumer read "no sink" as
 * "not reachable". Takes a package ROOT (subpaths already normalized away by `npmPackageOf`), except for
 * `node:fs/promises`, whose subpath is part of the builtin's identity.
 */
export function recognizedSinkKinds(pkg: string): SinkKind[] {
  const kinds: SinkKind[] = [];
  const modeled = (kind: SinkKind) => PACKAGE_SINK_MODELS.some((m) => m.package === pkg && m.sinkKind === kind);
  if (isDbPackage(pkg) || modeled('db')) kinds.push('db');
  if (isFsPackage(pkg) || modeled('fs')) kinds.push('fs');
  if (isExecPackage(pkg) || modeled('exec')) kinds.push('exec');
  if (isHttpPackage(pkg) || modeled('http')) kinds.push('http');
  if (modeled('eval')) kinds.push('eval');
  return kinds;
}

/** The model for a package API reached through `receiver`, among the records that name a receiver. */
function receiverModel(pkg: string, receiver: NonNullable<PackageSinkModel['receiver']>, api: string): PackageSinkModel | undefined {
  return PACKAGE_SINK_MODELS.find((m) => m.receiver === receiver && m.package === pkg && m.api === api);
}

/**
 * The method name to read a sink's own call by. The callee's name, unless it names no API the generic
 * table knows and the sink came from a package model: a module called under a local name
 * (`crossSpawn(cmd)`), an aliased import, or a static member (`MongoClient.connect`) is read as the API
 * it was recognized as.
 */
export function roleMethodOf(sink: Pick<Sink, 'kind' | 'package' | 'op'>, calleeName: string | undefined): string | undefined {
  if (calleeName !== undefined && ARGUMENT_ROLES[sink.kind]?.[calleeName] !== undefined) return calleeName;
  return sinkModelOf(sink) !== undefined ? sink.op : calleeName;
}

/** The model a recognized sink came from, by its package, kind and op. */
export function sinkModelOf(sink: Pick<Sink, 'kind' | 'package' | 'op'>): PackageSinkModel | undefined {
  if (sink.package === undefined || sink.op === undefined) return undefined;
  return PACKAGE_SINK_MODELS.find((m) => m.package === sink.package && m.sinkKind === sink.kind && m.api === sink.op);
}

export interface ModuleGraph {
  /** Sinks of `exportName` in the module `specifier` resolves to, relative to `fromFile`. */
  importedSinks(fromFile: string, specifier: string, exportName: string): Sink[];
  /**
   * What `exportName` traces to inside the module `specifier` resolves to — for a client instance
   * re-exported from a local module (`export const db = createClient(...)`). ONE hop: a re-export
   * chain (`export { db } from './client'`) is not followed.
   *
   * Three parts, because the package alone cannot answer whether the NAME belongs to that package:
   *   package  the npm package the value came from
   *   origin   `direct` — the target module imported this very binding from the package;
   *            `factory` — the target module DERIVED it (a call result, or its own function)
   *   name     what the target module knows the binding as inside the package, i.e. its import
   *            alias resolved back (`import { merge as deepMerge }` → `merge`). The consumer's
   *            local name is the app's choice and is not part of the package's surface.
   */
  importedBinding(
    fromFile: string,
    specifier: string,
    exportName: string,
  ): { package: string; origin: 'direct' | 'factory'; name: string } | undefined;
  /**
   * The in-project file a RELATIVE specifier resolves to, or undefined — a bare package specifier, a path
   * that resolves to nothing, or a target outside the project boundary. Exposed because a caller that
   * wants to analyse the target itself (rather than ask this graph about it) still needs the same
   * resolution and the same boundary refusal; re-deriving either would let them drift apart.
   */
  resolveLocal(fromFile: string, specifier: string): string | undefined;
}

export interface SinkContext {
  /** Absolute path of the file being analyzed (for resolving relative imports). */
  file: string;
  /** The same file, REPO-RELATIVE — part of a sink's identity, so it must not vary by machine. */
  owner: string;
  graph: ModuleGraph;
}

// --- sinks (agnostic) -------------------------------------------------------
/**
 * A file's helper functions and the sinks each one reaches.
 *
 * `byDeclaration` is keyed by the helper's declaring identifier, so a call reaches the helper its name
 * resolves to in scope: two handlers that each define their own `run` get their own sinks. `byName` is
 * for callers that only have an exported name to go on; a top-level declaration wins over a nested one.
 */
export interface LocalSinks {
  byDeclaration: Map<any, Sink[]>;
  byName: Map<string, Sink[]>;
}

export function collectLocalSinks(sf: any, ts: TsModule, bindings: Bindings, ctx?: SinkContext): LocalSinks {
  const byDeclaration = new Map<any, Sink[]>();
  const byName = new Map<string, Sink[]>();
  const record = (name: any, body: any, topLevel: boolean) => {
    const sinks = directSinks(body, ts, bindings, ctx);
    byDeclaration.set(name, sinks);
    if (topLevel || !byName.has(name.text)) byName.set(name.text, sinks);
  };
  const visit = (node: any, depth: number) => {
    const topLevel = depth === 0;
    if (ts.isFunctionDeclaration(node) && node.name && node.body) record(node.name, node.body, topLevel);
    else if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer && isFnLike(decl.initializer, ts)) {
          record(decl.name, decl.initializer.body, topLevel);
        }
      }
    }
    ts.forEachChild(node, (child: any) => visit(child, depth + (ts.isSourceFile(node) ? 0 : 1)));
  };
  visit(sf, 0);
  return { byDeclaration, byName };
}

export function sinksFrom(arrowOrNode: any, ts: TsModule, localSinks: LocalSinks, bindings: Bindings, ctx?: SinkContext): Sink[] {
  if (!arrowOrNode) return [];
  const body = arrowOrNode.isSyntheticBody ? arrowOrNode.body
    : isFnLike(arrowOrNode, ts) ? arrowOrNode.body : arrowOrNode;
  if (!body) return [];
  const sinks = directSinks(body, ts, bindings, ctx);
  for (const callee of localCallIdentifiers(body, ts)) {
    const called = callee.text;
    const declaration = declarationOf(callee, ts);
    // Same-file helper: the one this call's name resolves to in scope.
    const helper = declaration === undefined ? undefined : localSinks.byDeclaration.get(declaration);
    for (const s of helper ?? []) sinks.push(s);
    // Imported helper: the name resolves to a RELATIVE module → follow one hop into it. Only when the
    // name is not bound by something closer, such as a parameter or a local of the same name.
    if (ctx && (declaration === undefined || isModuleLevel(declaration, ts))) {
      const spec = bindings.resolve(called);
      if (spec && spec.startsWith('.')) {
        for (const s of ctx.graph.importedSinks(ctx.file, spec, bindings.exportNameOf(called) ?? called)) sinks.push(s);
      }
    }
  }
  // `import * as helper from './util'; helper.save(x)` — the namespace twin of the imported-helper hop
  // above. `directSinks` correctly refuses to call that receiver a dependency sink, so without this the
  // helper's REAL sinks would vanish with it and the endpoint would look clean. Sinks found this way
  // carry the helper's file, which already bars them from auto-generating a rule (no local call site).
  if (ctx) {
    for (const [root, member] of namespaceMemberCalls(body, ts)) {
      const spec = bindings.resolve(root);
      if (spec && spec.startsWith('.')) {
        for (const s of ctx.graph.importedSinks(ctx.file, spec, member)) sinks.push(s);
      }
    }
  }
  return dedupeSinks(sinks, ctx?.owner ?? '');
}

/** `c.req` where `c` is a function parameter: a request handler's context, not a database client. */
function isContextRequest(node: any, ts: TsModule): boolean {
  if (!ts.isPropertyAccessExpression(node) || node.name.text !== 'req' || !ts.isIdentifier(node.expression)) return false;
  const declaration = declarationOf(node.expression, ts);
  for (let cur = declaration?.parent; cur; cur = cur.parent) {
    if (ts.isParameter(cur)) return true;
    if (!ts.isBindingElement(cur) && !ts.isObjectBindingPattern(cur) && !ts.isArrayBindingPattern(cur)) return false;
  }
  return false;
}

/**
 * Whether a declaring identifier is bound at module level (an import, a top-level `require`), which is
 * where module bindings resolve names. A parameter or a function-local of the same name is not.
 */
function isModuleLevel(declaration: any, ts: TsModule): boolean {
  for (let cur = declaration?.parent; cur; cur = cur.parent) {
    if (ts.isSourceFile(cur)) return true;
    if (ts.isFunctionLike(cur) || ts.isBlock(cur) || ts.isClassLike(cur)) return false;
  }
  return false;
}

/** `ns.member(...)` calls in a subtree, as [namespace root, member] pairs. */
function namespaceMemberCalls(node: any, ts: TsModule): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const visit = (n: any) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression)) {
      out.push([n.expression.expression.text, n.expression.name.text]);
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

// Provider-agnostic sink recognizers over a subtree. Each sink is tagged with the npm package behind
// it: resolved precisely from the call's base identifier via the file's imports, else inferred from
// the file's imports of a known provider for that sink kind. A receiver that traces to a plain local
// object/class/function is NOT a dependency sink and is dropped.
function directSinks(node: any, ts: TsModule, bindings: Bindings, ctx?: SinkContext): Sink[] {
  const sinks: Sink[] = [];
  // `spec` is the raw module specifier the receiver came from, which `pkg` cannot express: a RELATIVE
  // specifier yields no package, and that is a positive fact (the receiver is app code) rather than the
  // absence of one (an untraceable receiver such as a handler param). The member-call recognizers below
  // need that distinction — `import * as helper from './util'; helper.exec(x)` is not child_process.
  const baseOf = (base: any): { pkg?: string; local?: boolean; root?: string; spec?: string; relative?: boolean; factory?: boolean } => {
    const root = base ? rootIdentifier(base, ts) : undefined;
    if (!root) return {};
    const spec = bindings.resolve(root);
    const relative = spec !== undefined && (spec.startsWith('.') || spec.startsWith('/'));
    const pkg = npmPackageOf(spec);
    if (pkg) return { pkg, root, spec, ...(bindings.originOf(root) === 'factory' ? { factory: true } : {}) };
    // A RELATIVE receiver is app code — unless one hop away it is a dependency. `import { db } from
    // './lib/db'` where that module does `export const db = createClient(...)` is the most common layout
    // in generated apps, and treating it as app code made the sink vanish entirely. Ask the target module
    // what the export traces to: a package means the receiver IS that dependency (an import-to-import
    // chain, so `attribution: 'import'`), and NO package means it stays app code — which is what keeps
    // `import * as helper from './util'; helper.exec(x)` correctly sink-free.
    if (relative && ctx && spec) {
      const viaModule = ctx.graph.importedBinding(ctx.file, spec, bindings.exportNameOf(root) ?? root);
      if (viaModule) return { pkg: viaModule.package, root, spec, ...(viaModule.origin === 'factory' ? { factory: true } : {}) };
    }
    return { local: bindings.locals.has(root), root, spec, relative };
  };
  // Whether `package` is evidence or a guess. A resolved import binding is evidence ('import'); a
  // package inferred from the file's OTHER imports is a guess that is usually right ('inferred'); an
  // untraceable receiver is neither (undefined) and must not drive an auto-generated rule.
  const attributionOf = (b: { pkg?: string }, pkg: string | undefined): Sink['attribution'] =>
    b.pkg ? 'import' : pkg ? 'inferred' : undefined;
  /**
   * Claim `provider: 'sql'` only when the package actually establishes a database API. A traced package
   * that is not a DB provider stays in the INVENTORY (a `.query()` on it is worth a human's attention)
   * but is marked so no rule can be compiled from it — and it does not get to call itself SQL.
   */
  const dbApi = (pkg: string | undefined, attribution: Sink['attribution']): { provider?: string; apiUnconfirmed?: true } => {
    if (pkg && !isDbPackage(pkg)) return { apiUnconfirmed: true };
    // `provider` is a claim about the API at THIS call site, so it needs the receiver — not just the file.
    // An INFERRED package means "this file talks to pg", never "this receiver is a pg client", and
    // `res.locals.db.query(x)` in a file that imports pg is exactly that. The flow is already refused;
    // asserting `provider: 'sql'` anyway would overstate it in the inventory, where a human reads it.
    // `package` still carries the hint, and `attribution` already says how strong it is — deriving the
    // claim from it here keeps one source of truth rather than a second confidence field to drift.
    return attribution === 'import' || attribution === 'global' ? { provider: 'sql' } : {};
  };
  const infer = (kind: 'db' | 'http'): string | undefined => {
    const table = kind === 'db' ? DB_PACKAGES : HTTP_PACKAGES;
    for (const p of table) if (bindings.imports.has(p)) return p;
    return undefined;
  };
  const push = (s: Sink) => sinks.push(s);
  /**
   * A call or construction of a modeled package API (`PACKAGE_SINK_MODELS` records with a `receiver`).
   * The receiver must resolve to the package through this file's imports, or for `instance` through a
   * traced factory; a name that merely matches is app code. One sink per call: a call an earlier
   * recognizer already reported under the same kind is left to it.
   */
  /**
   * The `new` expression a receiver was made by: the receiver itself (`new VM().run`), or the initializer
   * of the variable it names (`const vm = new VM(); vm.run`). Anything reached through a member, a call
   * or an element access is a value the instance handed back, and has none.
   */
  const constructorOfReceiver = (receiver: any): any | undefined => {
    const unwrap = (e: any) => { while (e && ts.isParenthesizedExpression(e)) e = e.expression; return e; };
    const r = unwrap(receiver);
    if (ts.isNewExpression(r)) return r;
    if (!ts.isIdentifier(r)) return undefined;
    const decl = declarationOf(r, ts)?.parent;
    const init = decl && ts.isVariableDeclaration(decl) && decl.name === declarationOf(r, ts) ? unwrap(decl.initializer) : undefined;
    return init && ts.isNewExpression(init) ? init : undefined;
  };
  /** Whether `made` constructs one of `exports` of `pkg`, through this file's direct import of it. */
  const constructedExportOf = (made: any, pkg: string, exports: readonly string[]): boolean => {
    if (!made) return false;
    const names: string[] = [];
    let cur = made.expression;
    while (ts.isPropertyAccessExpression(cur)) { names.unshift(cur.name.text); cur = cur.expression; }
    if (!ts.isIdentifier(cur) || isShadowedByEnclosingBinding(made, cur.text, ts)) return false;
    if (npmPackageOf(bindings.resolve(cur.text)) !== pkg || bindings.originOf(cur.text) !== 'direct') return false;
    const prefix = bindings.isPackageMember(cur.text) ? [bindings.exportNameOf(cur.text) ?? cur.text] : [];
    return exports.includes([...prefix, ...names].join('.'));
  };
  const modeledSink = (n: any, constructing: boolean) => {
    const callee = n.expression;
    const names: string[] = [];
    let cur = callee;
    while (ts.isPropertyAccessExpression(cur)) {
      names.unshift(cur.name.text);
      cur = cur.expression;
    }
    let found: { model: PackageSinkModel; pkg: string } | undefined;
    if (ts.isIdentifier(cur) && !isShadowedByEnclosingBinding(n, cur.text, ts)) {
      const root = cur.text;
      const pkg = npmPackageOf(bindings.resolve(root));
      if (pkg && bindings.originOf(root) === 'direct') {
        const prefix = bindings.isPackageMember(root) ? [bindings.exportNameOf(root) ?? root] : [];
        const api = [...prefix, ...names].join('.');
        const model = constructing ? receiverModel(pkg, 'constructor', api)
          : api === '' ? PACKAGE_SINK_MODELS.find((m) => m.receiver === 'module' && m.package === pkg)
          : receiverModel(pkg, 'export', api);
        if (model) found = { model, pkg };
      }
    }
    if (!found && !constructing && ts.isPropertyAccessExpression(callee)) {
      const b = baseOf(callee.expression);
      const model = b.pkg && !isShadowedByEnclosingBinding(n, b.root!, ts)
        ? receiverModel(b.pkg, 'instance', callee.name.text)
        : undefined;
      // A record naming `constructedFrom` takes only a receiver constructed from those exports; any other
      // traced value of the package (what the sandbox handed back) is not that API's receiver.
      const accepted = model === undefined ? false
        : model.constructedFrom !== undefined ? constructedExportOf(constructorOfReceiver(callee.expression), b.pkg!, model.constructedFrom)
        : b.factory === true;
      if (accepted) found = { model: model!, pkg: b.pkg! };
    }
    if (!found) return;
    const span = spanOf(n);
    const kind = found.model.sinkKind;
    if (sinks.some((s) => s.kind === kind && s.start !== undefined && s.start === span.start && s.end === span.end)) return;
    push({ kind, package: found.pkg, op: found.model.api, attribution: 'import', ...span });
  };
  const visit = (n: any) => {
    // A function that is DECLARED here but not invoked here is not reached by this endpoint — walking
    // into it would report sinks the endpoint never touches (e.g. an unused local helper that shells
    // out). Skip those subtrees; when the handler DOES call such a helper, `localCallIdentifiers` +
    // `collectLocalSinks` bring its sinks in by name. Inline callbacks / IIFEs are NOT skipped — those
    // do run (`items.map(x => db.insert(x))`, `.then(...)`).
    if (n !== node && isUninvokedFunctionDeclaration(n, ts)) return;
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      // db: `.from("t").<op>()` (supabase/knex/kysely)
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'from') {
        const b = baseOf(callee.expression);
        const t = n.arguments[0];
        const table = t && ts.isStringLiteralLike(t) ? t.text : undefined;
        const parent = n.parent;
        if (!b.local && !b.relative && parent && ts.isPropertyAccessExpression(parent) && DB_OPS.has(parent.name.text)) {
          const pkg = b.pkg ?? infer('db');
          const attribution = attributionOf(b, pkg);
          push({ kind: 'db', ...dbApi(pkg, attribution), package: pkg, table, op: parent.name.text, attribution, ...spanOf(opCallOf(parent, ts)) });
        }
      }
      if (ts.isPropertyAccessExpression(callee)) {
        const method = callee.name.text;
        const b = baseOf(callee.expression);
        // `!b.relative` is the member-call twin of the bare-call justification below: a receiver that
        // resolves to a RELATIVE module is app code, whatever its methods are named. Without it,
        // `import * as helper from './util'; helper.exec(req.body.cmd)` was read as child_process and
        // produced a proven, auto-generatable command-injection candidate for harmless local code.
        // Such a receiver is not dropped outright — `sinksFrom` follows it into its module instead.
        if (!b.local && !b.relative) {
          // db: prisma-style `prisma.<model>.<op>()` — the op names are generic (`delete`, `update`, …),
          // so require a real prisma signal: a resolved binding, the import, or a prisma-named receiver.
          if (PRISMA_OPS.has(method) && ts.isPropertyAccessExpression(callee.expression)) {
            const prismaLikely = b.pkg === '@prisma/client' ||
              (!b.pkg && (bindings.imports.has('@prisma/client') || /prisma/i.test(b.root ?? '')));
            // Same rule for the provider claim: only a resolved receiver earns `provider: 'prisma'`; a
            // prisma-NAMED receiver is a hint, and `package` + `attribution` already say so.
            if (prismaLikely) push({ kind: 'db', ...(b.pkg ? { provider: 'prisma' } : {}), package: '@prisma/client', table: callee.expression.name.text, op: method, attribution: b.pkg ? 'import' : 'inferred', ...spanOf(n) });
          }
          // db: raw `.query(` / `.execute(`. Any object can have a `.query` method, so an untraceable
          // receiver stays in the inventory with NO attribution — visible to a human, never auto-ruled.
          // A handler context's request accessor (Hono's `c.req.query('q')`) reads the query string.
          if ((method === 'query' || method === 'execute') && !isContextRequest(callee.expression, ts)) {
            const pkg = b.pkg ?? infer('db');
            const attribution = attributionOf(b, pkg);
            push({ kind: 'db', ...dbApi(pkg, attribution), package: pkg, op: method, attribution, ...spanOf(n) });
          }
          // fs / exec via a namespace: `fs.writeFile(` / `child_process.exec(`. The receiver must
          // actually resolve to a filesystem/process package — the method name alone proves nothing.
          if (FS_CALLS.test(method) && b.pkg && isFsPackage(b.pkg)) {
            push({ kind: 'fs', package: b.pkg, op: method, attribution: 'import', ...spanOf(n) });
          }
          if (EXEC_CALLS.test(method) && b.pkg && isExecPackage(b.pkg)) {
            push({ kind: 'exec', package: b.pkg, op: method, attribution: 'import', ...spanOf(n) });
          }
          // `serialize.unserialize(` — the usual shape, since the package exports an object. Same rule as
          // fs/exec above: the receiver must resolve to a recognized package, because the method name on
          // its own proves nothing.
          if (b.pkg && deserializeModel(b.pkg, method)) {
            push({ kind: 'eval', provider: b.root, package: b.pkg, op: method, attribution: 'import', ...spanOf(n) });
          }
          // http: any client whose binding resolves to a known http package (`axios.get`, `ky.post`,
          // `http.request`), else the classic identifiers by name as a heuristic.
          if (HTTP_MEMBER_METHODS.has(method)) {
            if (b.pkg && isHttpPackage(b.pkg)) {
              push({ kind: 'http', provider: b.root, package: b.pkg, op: method, attribution: 'import', ...spanOf(n) });
            } else if (!b.spec && ts.isIdentifier(callee.expression) && /^(axios|http|https|got|ky)$/.test(callee.expression.text)) {
              push({ kind: 'http', provider: callee.expression.text, package: infer('http'), op: method, attribution: 'inferred', ...spanOf(n) });
            }
          }
        }
      }
      // Bare calls: `fetch(…)` / `exec(…)` / `readFile(…)` / `eval(…)`. A dangerous NAME is not a
      // dangerous API: `import { fetch } from './util'` and a callback parameter named `fetch` both look
      // identical here, and treating either as an HTTP request produced a FALSE SSRF candidate. So the
      // call must be justified — either it resolves to a module that plausibly provides that API, or it
      // is a genuine unresolved global (only `fetch`/`eval`/`Function` ever are).
      if (ts.isIdentifier(callee) && !bindings.locals.has(callee.text)) {
        const name = callee.text;
        const spec = bindings.resolve(name);
        const pkg = npmPackageOf(spec);
        const shadowed = isShadowedByEnclosingBinding(n, name, ts);
        // A relative import resolves to no package: it's app code, not the API it shares a name with.
        const fromModule = spec !== undefined;
        const trueGlobal = !fromModule && !shadowed;

        if (HTTP_CALLS.test(name)) {
          if (pkg && isHttpPackage(pkg)) push({ kind: 'http', provider: name, package: pkg, op: 'request', attribution: 'import', ...spanOf(n) });
          else if (name === 'fetch' && trueGlobal) push({ kind: 'http', provider: 'fetch', op: 'request', attribution: 'global', ...spanOf(n) });
        }
        // `readFile`/`exec` are never globals: without a matching module binding this is app code.
        if (FS_CALLS.test(name) && pkg && isFsPackage(pkg)) {
          push({ kind: 'fs', package: pkg, op: name, attribution: 'import', ...spanOf(n) });
        }
        if (EXEC_CALLS.test(name) && pkg && isExecPackage(pkg)) {
          push({ kind: 'exec', package: pkg, op: name, attribution: 'import', ...spanOf(n) });
        }
        if (name === 'eval' && trueGlobal) push({ kind: 'eval', op: 'eval', attribution: 'global', ...spanOf(n) });
        // A destructured import: `const { unserialize } = require('node-serialize')`. Never a global, so
        // without a resolved package binding this is app code that happens to share the name.
        if (pkg && deserializeModel(pkg, name)) {
          push({ kind: 'eval', package: pkg, op: name, attribution: 'import', ...spanOf(n) });
        }
      }
    }
    if (ts.isCallExpression(n) && (ts.isIdentifier(n.expression) ? !bindings.locals.has(n.expression.text) : true)) modeledSink(n, false);
    if (ts.isNewExpression(n)) modeledSink(n, true);
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'Function'
        && !bindings.locals.has('Function') && !isShadowedByEnclosingBinding(n, 'Function', ts)) {
      push({ kind: 'eval', op: 'new Function', attribution: 'global', ...spanOf(n) });
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return sinks;
}

// --- adapter summaries: which argument means what ---------------------------
// Small, testable per-library summaries, keyed by sink kind so an overloaded name (`get`) can't be read
// as the wrong thing. This is the cheap foundation the review recommended BEFORE a whole-program
// dataflow engine: without argument roles, "the input reaches this sink" cannot be turned into a rule,
// because the mitigation class depends on WHICH argument received the value.
const ARGUMENT_ROLES: Record<string, Record<string, ArgumentRole[]>> = {
  exec: {
    exec: ['command'], execSync: ['command'],
    execFile: ['file', 'args'], execFileSync: ['file', 'args'],
    spawn: ['command', 'args'], spawnSync: ['command', 'args'], fork: ['file', 'args'],
  },
  http: {
    fetch: ['url', 'init'], request: ['url', 'options'],
    get: ['url', 'options'], head: ['url', 'options'], delete: ['url', 'options'],
    post: ['url', 'body'], put: ['url', 'body'], patch: ['url', 'body'],
  },
  fs: {
    readFile: ['path'], readFileSync: ['path'], open: ['path'],
    writeFile: ['path', 'content'], writeFileSync: ['path', 'content'],
    appendFile: ['path', 'content'],
    unlink: ['path'], rm: ['path'], rmSync: ['path'], mkdir: ['path'], readdir: ['path'], stat: ['path'],
    createReadStream: ['path'], createWriteStream: ['path'],
  },
  db: {
    query: ['sql', 'values'], execute: ['sql', 'values'],
    insert: ['values'], update: ['values'], upsert: ['values'], select: ['columns'],
    // Filters: the value half is still request data reaching the query, but as a bound parameter.
    eq: ['column', 'value'], neq: ['column', 'value'], gt: ['column', 'value'], gte: ['column', 'value'],
    lt: ['column', 'value'], lte: ['column', 'value'], like: ['column', 'value'], ilike: ['column', 'value'],
    match: ['values'], filter: ['column', 'value'],
  },
  eval: { eval: ['code'], Function: ['code'] },
};

/**
 * The (sink kind, argument role) pairs where a request value arriving is inherently dangerous AND a rule
 * can express the mitigation. Deliberately narrow — notably `db`+`values` is absent: a request value in
 * a parameterized insert is genuine reachability signal but not a blockable pattern by itself.
 */
export const CANDIDATE_FAMILIES: Record<string, Partial<Record<ArgumentRole, CandidateFamily>>> = {
  http: { url: 'ssrf' },
  exec: { command: 'command-injection', file: 'command-injection', args: 'command-injection' },
  fs: { path: 'path-traversal' },
  db: { sql: 'sql-injection' },
  eval: { code: 'code-injection' },
};

/**
 * Role of argument `index` for this call, given the sink kind it was recognized as.
 *
 * `pkg` is the sink's package, given only for the sink's OWN call: a package model is that package's API
 * and says nothing about a same-named method of another package, or of another call in the same chain.
 */
export function argumentRoleOf(sinkKind: string, method: string | undefined, index: number, total = 0, pkg?: string): ArgumentRole {
  // `new Function(a, b, "return a+b")` — every argument but the LAST declares a parameter name; only the
  // last one is executable code. An index-based table cannot express that.
  if (sinkKind === 'eval' && method === 'Function') return index === total - 1 ? 'code' : 'args';
  // `unserialize(payload)` — the payload IS the executed code, so argument 0 carries the `code` role and
  // therefore the `code-injection` candidate family. Without this the flow lands on `unknown` and no rule
  // can be compiled from it. Other arguments of a modeled call fall through to the generic table.
  const packageModel = pkg === undefined ? undefined : PACKAGE_SINK_MODELS.find(
    (model) => model.package === pkg && model.sinkKind === sinkKind && model.api === method,
  );
  if (packageModel && index === (packageModel.argumentIndex ?? 0)) return packageModel.argumentRole;
  const table = method ? ARGUMENT_ROLES[sinkKind]?.[method] : undefined;
  return table?.[index] ?? 'unknown';
}

// Deterministic identity for a sink, so `Flow.sink` (an embedded copy) can be correlated back to the
// inventory entry without deep-equality. `owner` is the endpoint's own repo-relative file, which the
// span alone does NOT imply: duplicated route boilerplate across two files puts the same call at the
// same offsets, and hashing only the span made those sinks share an id while the schema promises
// map-wide identity. A repo-relative path (never absolute) keeps the id stable across machines.
function sinkId(s: Sink, owner: string): string {
  return createHash('sha256')
    .update([s.kind, s.provider, s.package, s.table, s.op, s.file ?? owner, s.start, s.end].join('|'))
    .digest('hex')
    .slice(0, 12);
}

function dedupeSinks(sinks: Sink[], owner: string): Sink[] {
  const seen = new Set<string>();
  const out: Sink[] = [];
  for (const s of sinks) {
    const key = `${s.kind}:${s.provider}:${s.package}:${s.table}:${s.op}:${s.line}:${s.start}`;
    if (!seen.has(key)) { seen.add(key); out.push({ ...s, id: sinkId(s, owner) }); }
  }
  return out;
}
