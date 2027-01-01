// webpack plugin, and the Next.js wrapper built on it.
//
//   // webpack.config.js (server build)
//   plugins: [new PatchstackProbesWebpackPlugin()]
//
//   // next.config.mjs
//   import { withPatchstackProbes } from '@patchstack/connect/probes';
//   export default withPatchstackProbes({ … });
//
// The plugin adds a pre-loader for dependency files and puts the probe registry stub at the top of every
// emitted script, after its hashbang and directive prologue. The loader's output depends only on the file
// and the options, so webpack caches it like any other module; each instrumented module carries its probe
// names in its build info, and the probe map is assembled from the modules in the compilation, cached or
// not. webpack 4 has no hook to add that stub to emitted files, so there each instrumented module carries
// its own copy of the stub and its names instead.
//
// The Next.js wrapper covers both of its bundlers: webpack (`next build --webpack`, and Next.js before 16)
// through the plugin, and Turbopack (the default from Next.js 16) through the same loader as a
// `turbopack.rules` entry. Turbopack has no hook for a stub or a probe map: in a production build for
// Node each module imports one shared stub module (aliased in the config) and leaves its probe names to
// a record, which the build gathers into the probe map once it has compiled; elsewhere (`next dev`, the
// edge runtime) each module carries the stub and its names itself. It
// also asks Next.js to bundle Pages Router dependencies; packages listed in `serverExternalPackages` stay
// external and need the load-time hooks or `patchstack-connect probes instrument`.
//
// Builds for a browser target are left alone unless `client` is set: probe rules run on the server.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bannerSource, REGISTRY, REGISTRY_VERSION, STARTER_FILE, startWith, STUB_SOURCE } from '../protect/probes/stub.js';
import { defaultCacheDir } from './plan-cache.js';
import { writeWhole } from './write-whole.js';
import { wrapNextEntries } from './next-entry.js';
import { instrumentationGuard, starterSource } from './starter.js';
import { TRANSFORM_VERSION } from './transform.js';
import { DEFAULT_MANIFEST, DEPENDENCY_SCRIPT, EDGE_RUNTIME_CONDITIONS, ProbeBuildSession, advisoryListFor, edgeAllDependencies, probesDisabled, prologueEnd, type ProbeBuildOptions, type ProbeMapModule, type ProbeTarget } from './build.js';
import { writeAdvisoryStamp } from './advisory-list.js';

/** Where the loader leaves a module's probe map entry. */
export const BUILD_INFO_KEY = 'patchstackProbes';

/** Structural webpack types: Connect does not depend on webpack. */
interface Source {
  source(): string | Buffer;
}
interface ReplaceSourceLike extends Source {
  insert(pos: number, text: string): void;
}
interface ModuleLike {
  buildInfo?: Record<string, unknown>;
}
interface Compilation {
  hooks: { processAssets: { tap(options: { name: string; stage: number }, fn: (assets: Record<string, Source>) => void): void } };
  modules: Iterable<ModuleLike>;
  updateAsset(file: string, update: (source: Source) => Source): void;
  emitAsset(file: string, source: Source): void;
}
interface Compiler {
  options: {
    module: { rules: unknown[] };
    target?: unknown;
    output?: { path?: string; module?: boolean; library?: { type?: string } };
    context?: string;
    resolve?: { conditionNames?: unknown };
  };
  hooks: {
    thisCompilation: { tap(name: string, fn: (compilation: Compilation) => void): void };
    beforeRun?: { tapPromise(name: string, fn: () => Promise<void>): void };
    watchRun?: { tapPromise(name: string, fn: () => Promise<void>): void };
  };
  /** webpack 5 and Rspack; absent in webpack 4. */
  webpack?: {
    Compilation: { PROCESS_ASSETS_STAGE_ADDITIONS: number; PROCESS_ASSETS_STAGE_ADDITIONAL: number };
    sources: {
      ReplaceSource: new (source: Source) => ReplaceSourceLike;
      RawSource: new (text: string) => Source;
    };
  };
}

export const WEBPACK_LOADER = fileURLToPath(new URL('./probes-webpack-loader.cjs', import.meta.url));

export interface WebpackProbeOptions extends ProbeBuildOptions {
  /** Path of the loader module. Defaults to the one shipped beside this file. */
  loader?: string;
  /** Also instrument builds for a browser target. Off by default. */
  client?: boolean;
  /**
   * Where the output runs. Default: from webpack's `target` (`node…` → node, `webworker` → edge, else
   * browser). A `webworker` build is also how browser workers are built, so unless this is `'edge'` or
   * the build resolves the `workerd` or `edge-light` condition, `edgeAllDependencies` defaults to false.
   */
  target?: ProbeTarget;
}

/** What the loader receives: everything that decides a module's output, and nothing else. */
export interface ProbeLoaderOptions extends ProbeBuildOptions {
  target: ProbeTarget;
  /**
   * Each module carries the registry stub and its probe names itself: for bundlers where no plugin adds a
   * banner or collects a probe map (Turbopack, webpack 4).
   */
  standalone?: boolean;
  /** Add no probes: give back the originals of dependencies `probes instrument` changed on disk (browser builds). */
  originals?: boolean;
  /**
   * Each module imports `module`, one shared registry stub, and its probe names go to a record in
   * `records`, which the build gathers into the probe map: for Turbopack production builds on Node.
   */
  shared?: { module: string; records: string };
  /**
   * The project folder the loader looks the advisory list up for, where no plugin hook has given it
   * `advisoryList` (Turbopack, whose loaders run in their own processes): once per build in each process,
   * and once per request across processes (see advisory-list.ts).
   */
  advisoryRoot?: string;
  /**
   * A file holding a hash of the advisory list (see `writeAdvisoryStamp`), which each instrumented module
   * depends on, so a bundler cache rebuilds the module when the list changes. Set by the plugin.
   */
  advisoryStamp?: string;
}

function targetOf(target: unknown): ProbeTarget {
  const list = (Array.isArray(target) ? target : [target]).filter((t): t is string => typeof t === 'string');
  if (list.some((t) => t.startsWith('node') || t.startsWith('async-node') || t.startsWith('electron-main'))) return 'node';
  if (list.some((t) => t === 'webworker')) return 'edge';
  return 'browser';
}

export class PatchstackProbesWebpackPlugin {
  readonly options: WebpackProbeOptions;

  constructor(options: WebpackProbeOptions = {}) {
    this.options = options;
  }

  /** `given`: the compiler of webpack or Rspack, not typed here, so it fits either's own types. */
  apply(given: unknown): void {
    const compiler = given as Compiler;
    const target = this.options.target ?? targetOf(compiler.options.target);
    // With probes off a browser build still takes the originals: files an earlier `probes instrument`
    // changed stay on disk until it runs again.
    const off = probesDisabled();
    if (off && target !== 'browser') return;
    if (target === 'browser' && (this.options.client !== true || off)) {
      // A dependency `probes instrument` changed on disk goes into a browser bundle as it was. Added
      // whatever the context: a context below the folder that holds node_modules finds no journal there, and
      // the loader passes every file that carries no probes through as it is.
      compiler.options.module.rules.push({
        test: DEPENDENCY_SCRIPT,
        include: /[\\/]node_modules[\\/]/,
        enforce: 'pre',
        use: [{ loader: this.options.loader ?? WEBPACK_LOADER, options: { target, originals: true } satisfies ProbeLoaderOptions }],
      });
      return;
    }
    const name = 'PatchstackProbes';
    const { loader, client: _client, target: _target, ...build } = this.options;
    // webpack 4 has no `processAssets` to put the stub at the top of each chunk, so every module carries
    // its own, and its probe names: larger output, but the build works and the probes register.
    const modern = Boolean(compiler.webpack?.sources && compiler.webpack.Compilation);
    const conditions = compiler.options.resolve?.conditionNames;
    const clearEdge = this.options.target === 'edge' || (Array.isArray(conditions) && conditions.some((c) => EDGE_RUNTIME_CONDITIONS.includes(c)));
    const loaderOptions: ProbeLoaderOptions = {
      ...build,
      target,
      // Resolved here, environment included, so a persistent cache keyed on loader options sees a change.
      ...(target === 'edge' ? { edgeAllDependencies: edgeAllDependencies(build, clearEdge) } : {}),
      ...(modern ? {} : { standalone: true }),
    };
    // The advisory list, looked up once, before the first run, goes to every module through the loader
    // options: a list that changes applies from the next build or dev server. Where neither hook runs, the
    // loader looks it up itself.
    if (!build.advisoryList) {
      const root = typeof compiler.options.context === 'string' ? compiler.options.context : process.cwd();
      loaderOptions.advisoryRoot = root;
      let looked: Promise<void> | undefined;
      const lookUp = () =>
        (looked ??= advisoryListFor(build, root).then((list) => {
          loaderOptions.advisoryList = list;
          // webpack's persistent cache keys a module by the loader's place in the rules, not by its
          // options: each module depends on a stamp of the list instead, which changes only when the list does.
          const stamp = writeAdvisoryStamp(root, list);
          if (stamp !== null) loaderOptions.advisoryStamp = stamp;
        }));
      compiler.hooks.beforeRun?.tapPromise(name, lookUp);
      compiler.hooks.watchRun?.tapPromise(name, lookUp);
    }
    compiler.options.module.rules.push({
      test: DEPENDENCY_SCRIPT,
      include: /[\\/]node_modules[\\/]/,
      enforce: 'pre',
      use: [{ loader: loader ?? WEBPACK_LOADER, options: loaderOptions }],
    });
    if (!modern) return;
    const webpack = compiler.webpack!;
    const output = compiler.options.output;
    const format = target === 'node' ? (output?.module === true || output?.library?.type === 'module' ? 'esm' : 'cjs') : null;
    compiler.hooks.thisCompilation.tap(name, (compilation) => {
      const { ReplaceSource, RawSource } = webpack.sources;
      compilation.hooks.processAssets.tap(
        { name, stage: webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONS },
        (assets) => {
          const session = new ProbeBuildSession(loaderOptions, target);
          // A module whose copy of the registry stub the loader left out needs the banner's.
          let stubbed = false;
          for (const module of compilation.modules) {
            if (module.buildInfo?.[`${BUILD_INFO_KEY}Stub`] === true) stubbed = true;
            const record = module.buildInfo?.[BUILD_INFO_KEY] as [string, ProbeMapModule] | undefined;
            if (Array.isArray(record) && record.length === 2) session.add(record);
            const adopted = module.buildInfo?.[`${BUILD_INFO_KEY}Adopted`] as Record<string, ProbeMapModule> | undefined;
            if (adopted && typeof adopted === 'object') for (const entry of Object.entries(adopted)) session.add(entry);
          }
          session.carries = stubbed && target === 'node';
          if (!session.banner(format) && !stubbed) return;
          const out = output?.path ?? process.cwd();
          for (const file of Object.keys(assets)) {
            if (!/\.(c|m)?js$/.test(file)) continue;
            const banner = session.banner(format, file, out) || bannerSource(null);
            compilation.updateAsset(file, (old) => {
              const text = String(old.source());
              const replaced = new ReplaceSource(old);
              replaced.insert(prologueEnd(text), `;${banner}`);
              return replaced;
            });
          }
          const manifest = session.manifestName();
          if (manifest) compilation.emitAsset(manifest, new RawSource(JSON.stringify(session.manifest())));
          const starterName = session.starterName();
          const starter = starterName === null ? null : session.starter(typeof compiler.options.context === 'string' ? compiler.options.context : process.cwd(), out);
          if (starterName !== null && starter !== null) compilation.emitAsset(starterName, new RawSource(starter));
        },
      );
    });
  }
}

interface NextWebpackContext {
  isServer: boolean;
  nextRuntime?: 'nodejs' | 'edge';
}
type NextWebpack = (config: { plugins?: unknown[] } & Record<string, unknown>, context: NextWebpackContext) => unknown;

type TurbopackRule = Record<string, unknown> | string;
type AfterCompile = (context: { distDir: string; projectDir: string }) => unknown;
interface NextConfigLike {
  webpack?: NextWebpack | null;
  turbopack?: { rules?: Record<string, TurbopackRule | TurbopackRule[]>; resolveAlias?: Record<string, unknown> } & Record<string, unknown>;
  bundlePagesRouterDependencies?: boolean;
  distDir?: string;
  outputFileTracingIncludes?: Record<string, string[]>;
  compiler?: { runAfterProductionCompile?: AfterCompile } & Record<string, unknown>;
  env?: Record<string, string | undefined>;
  serverActions?: { allowedOrigins?: unknown } & Record<string, unknown>;
  experimental?: { serverActions?: { allowedOrigins?: unknown } & Record<string, unknown> } & Record<string, unknown>;
}

/**
 * The Server Action allowed origins the config lists, for the guard's site hostnames (`$site.hosts`):
 * Next.js reads them at build, so the wrapper passes them on in `env`, which Next.js gives the server.
 */
function allowedOriginsEnv(nextConfig: NextConfigLike): Record<string, string> {
  const list = nextConfig.serverActions?.allowedOrigins ?? nextConfig.experimental?.serverActions?.allowedOrigins;
  if (!Array.isArray(list)) return {};
  const origins = list.filter((o): o is string => typeof o === 'string' && o.length > 0 && o.length <= 253 && !o.includes(','));
  return origins.length > 0 ? { PATCHSTACK_NEXT_ALLOWED_ORIGINS: origins.slice(0, 64).join(',') } : {};
}

export interface NextProbeOptions extends WebpackProbeOptions {
  /**
   * Bundle Pages Router dependencies (`bundlePagesRouterDependencies`), so they pass through the build and
   * get probes, unless the config sets it. Default false: bundling changes how those packages load, so
   * it is the app's choice; `probes instrument` gives them probes where they are installed. Packages Next.js keeps external
   * (`serverExternalPackages` and its built-in list) are not bundled: load them through the Node hooks or
   * instrument them on disk (`patchstack-connect probes instrument`).
   */
  bundleDependencies?: boolean;
  /**
   * Add the Turbopack loader rules. Default: when the installed Next.js is 16 or later, or a Next.js 15
   * whose rules nest the built-in conditions (they are nested for it then).
   */
  turbopack?: boolean;
  /**
   * In a Turbopack production build for Node, share one registry stub across modules and write the probe
   * names to the probe map (`.next/server/chunks/patchstack-probes.json`) rather than into each module.
   * Default true; `false` puts both in every module, as `next dev` and the edge runtime do.
   */
  turbopackProbeMap?: boolean;
}

/** The major version of the Next.js the application resolves, or 0 when it cannot be read. */
function nextMajor(): number {
  try {
    const require = createRequire(join(process.cwd(), 'package.json'));
    const version = (require('next/package.json') as { version?: string }).version;
    return Number(String(version).split('.')[0]) || 0;
  } catch {
    return 0;
  }
}

/**
 * Before Next.js 16, whether the installed Next.js takes a top-level `turbopack` config whose rules nest
 * the built-in conditions (`{ foreign: { node: { loaders } } }`) and, for the shared stub, a
 * `runAfterProductionCompile` step: read from its config schema, which refuses a config it does not
 * know, so nothing is added where it cannot be read.
 */
export function nestedTurbopackRules(cwd = process.cwd()): { rules: boolean; afterCompile: boolean } {
  try {
    const schema = configSchema(cwd);
    const rules = /literal\(['"]foreign['"]\)/.test(schema) && /literal\(['"]edge-light['"]\)/.test(schema) && /\bturbopack:\s*zTurbopackConfig\b/.test(schema);
    return { rules, afterCompile: rules && schema.includes('runAfterProductionCompile') };
  } catch {
    return { rules: false, afterCompile: false };
  }
}

/** The source of the installed Next.js's config schema; throws where it cannot be read. */
function configSchema(cwd = process.cwd()): string {
  const require = createRequire(join(cwd, 'package.json'));
  return readFileSync(join(dirname(require.resolve('next/package.json')), 'dist', 'server', 'config-schema.js'), 'utf8');
}

/** Whether the installed Next.js runs a step of the config's once it has compiled (from 15.4). */
function compilesWithStep(): boolean {
  try {
    return configSchema().includes('runAfterProductionCompile');
  } catch {
    return false;
  }
}

/** Whether this `next build` runs Turbopack: `--turbopack` (or `--turbo`) on its command line, or TURBOPACK set. */
function turbopackRequested(): boolean {
  return Boolean(process.env.TURBOPACK) || process.argv.slice(2).some((arg) => arg === '--turbopack' || arg === '--turbo');
}

/** Extensions Turbopack rules are keyed by: one glob each. */
const TURBOPACK_GLOBS = ['*.js', '*.cjs', '*.mjs', '*.jsx', '*.ts', '*.cts', '*.mts', '*.tsx'];

/**
 * Wrap a Next.js config so its server and edge builds are instrumented, with webpack (`next build
 * --webpack`) or Turbopack (the default from Next.js 16). Client builds are left alone. The edge build
 * carries probe names inline and instruments the packages with known advisories unless `include` says
 * otherwise.
 *
 * Under Turbopack the loader runs in several worker processes and no plugin can add a chunk banner or
 * collect a probe map. A production build for Node shares one stub module and writes the probe map after
 * compiling (`turbopackProbeMap`); `next dev` and the edge runtime carry the stub and names in each
 * module. Probe globals are named after each file's content, so every worker names a file's probes the
 * same way.
 */
type NextConfigInput<T> = T | Promise<T> | ((...args: any[]) => T | Promise<T>);

// Any object is taken: Next.js's own `NextConfig` types `webpack`, `turbopack` and the rest more narrowly
// than `NextConfigLike` reads them, and a typed config (`const nextConfig: NextConfig`) must still compile.
export function withPatchstackProbes<T extends object>(nextConfig: T, options?: NextProbeOptions): T;
export function withPatchstackProbes<T extends object>(nextConfig: Promise<T>, options?: NextProbeOptions): Promise<T>;
export function withPatchstackProbes<T extends object, A extends unknown[]>(
  nextConfig: (...args: A) => T | Promise<T>,
  options?: NextProbeOptions,
): (...args: A) => T | Promise<T>;
export function withPatchstackProbes<T extends object>(nextConfig: NextConfigInput<T>, options: NextProbeOptions = {}): NextConfigInput<T> {
  // With probes off, only the browser build of `next build` and `next dev` is changed: it takes the
  // originals of files `probes instrument` changed on disk, before or while it runs. A config loaded for
  // anything else (`next start`) stays as it is. The journal is never read for this.
  if (probesDisabled() && typeof nextConfig !== 'function' && !browserOriginals(undefined)) return nextConfig;
  // A config can be a function of the phase (`(phase, { defaultConfig }) => config`), and either form
  // may be a promise: wrap what it gives, never copy the function or the promise itself.
  if (typeof nextConfig === 'function') {
    const configFor = nextConfig;
    return (...args: unknown[]) => {
      const out = configFor(...args);
      return isPromise(out) ? out.then((config) => wrapNextConfig(config, options, args[0])) : wrapNextConfig(out, options, args[0]);
    };
  }
  if (isPromise(nextConfig)) return nextConfig.then((config) => wrapNextConfig(config, options));
  return wrapNextConfig(nextConfig, options);
}

function isPromise<T>(value: unknown): value is Promise<T> {
  return typeof (value as { then?: unknown } | null)?.then === 'function';
}

/**
 * Whether this config is loaded for `next build`: the phase a function config is called with, or else
 * the command line. `next start` loads the config too, in production, and must write nothing.
 */
function productionBuild(phase: unknown): boolean {
  return process.env.NODE_ENV === 'production' && buildCommand(phase);
}

/** The same, whatever NODE_ENV says: an app may build with one of its own (`staging`). */
function buildCommand(phase: unknown): boolean {
  if (typeof phase === 'string') return phase === 'phase-production-build';
  return process.env.NEXT_PHASE === 'phase-production-build' || process.argv.slice(2).includes('build');
}

/**
 * Whether this config is loaded for `next dev`: the phase a function config is called with, or else the
 * environment Next.js sets for it. A dev server runs on while another app's build instruments the
 * dependencies they share, so what is on disk when it starts says nothing about later.
 */
function devServer(phase: unknown): boolean {
  if (typeof phase === 'string') return phase === 'phase-development-server';
  return process.env.NODE_ENV === 'development';
}

/**
 * Whether the browser build gets the loader that takes the originals: in every `next dev` and `next
 * build`, in a workspace or not, whatever is on disk when the config loads. A `probes instrument` (this
 * app's own, or another's sharing its node_modules) may change the files while the build or dev server
 * runs. The loader passes a file that carries no probes through after one string search, so a clean
 * tree costs next to nothing. Never reads the journal.
 */
function browserOriginals(phase: unknown): boolean {
  // `next build` compiles in a build worker, which loads the config again without the phase or the command
  // line: Turbopack takes its rules from there.
  return devServer(phase) || productionBuild(phase) || (process.env.NODE_ENV === 'production' && process.env.NEXT_PRIVATE_BUILD_WORKER === '1');
}

/** The shared stub, or null where it cannot be written (a read-only cache): then each module carries its own. */
function turbopackSharedOrNull(distDir: string): { alias: string; records: string } | null {
  try {
    return turbopackShared(distDir);
  } catch (error) {
    console.warn(`[patchstack] dormant probes: could not write the shared probe stub (${(error as Error)?.message ?? error}); each module carries its own.`);
    return null;
  }
}

function wrapNextConfig<T extends NextConfigLike>(nextConfig: T, options: NextProbeOptions, phase?: unknown): T {
  if (nextConfig === null || typeof nextConfig !== 'object') return nextConfig;
  const off = probesDisabled();
  if (off && !browserOriginals(phase)) return nextConfig;
  const { bundleDependencies, turbopack: _turbopack, turbopackProbeMap: _map, ...pluginOptions } = options;
  const previous = nextConfig.webpack;
  const webpack: NextWebpack = (config, context) => {
    const out = (typeof previous === 'function' ? previous(config, context) : config) as typeof config;
    const target: ProbeTarget = context.isServer ? pluginOptions.target ?? (context.nextRuntime === 'edge' ? 'edge' : 'node') : 'browser';
    (out.plugins ??= []).push(new PatchstackProbesWebpackPlugin({ ...pluginOptions, target }));
    return out;
  };
  const { loader, client: _client, target, ...build } = pluginOptions;
  const major = nextMajor();
  // Next.js 15 takes no `condition` on a rule, but its rules nest the same built-in conditions.
  const nestedSupport = major === 15 && options.turbopack !== false ? nestedTurbopackRules() : { rules: false, afterCompile: false };
  const nested = options.turbopack === undefined && nestedSupport.rules;
  const turbopack = options.turbopack ?? (major >= 16 || nested);
  // A production build on Node shares one stub and gathers the probe names into the probe map, which
  // the build writes once it has compiled. Elsewhere (`next dev`, the edge runtime, a Next.js without
  // that step) each module carries both.
  const shared = !off && turbopack && (!nested || nestedSupport.afterCompile) && options.turbopackProbeMap !== false && productionBuild(phase) ? turbopackSharedOrNull(nextConfig.distDir ?? '.next') : null;
  const turbopackLoader = (runtime: ProbeTarget) => ({
    loader: loader ?? WEBPACK_LOADER,
    options: {
      ...build,
      // Turbopack runs loaders in their own processes, which look the advisory list up (once per request).
      ...(build.advisoryList ? {} : { advisoryRoot: process.cwd() }),
      target: target ?? runtime,
      // Resolved here, environment included, so Turbopack's cache, keyed on loader options, sees a change.
      ...((target ?? runtime) === 'edge' ? { edgeAllDependencies: edgeAllDependencies(build) } : {}),
      ...(shared && runtime === 'node' && (target ?? runtime) === 'node' ? { shared: { module: TURBOPACK_STUB, records: shared.records } } : { standalone: true }),
    } satisfies ProbeLoaderOptions,
  });
  // Dependencies only (`foreign`), on the server only: Node.js and the edge runtime each get their target.
  // With probes off, neither.
  const server: TurbopackRule[] = off ? [] : [
    { condition: { all: ['foreign', 'node'] }, loaders: [turbopackLoader('node')] },
    { condition: { all: ['foreign', 'edge-light'] }, loaders: [turbopackLoader('edge')] },
  ];
  // The browser gets the originals of dependencies `probes instrument` changed on disk, in every `next
  // dev` and `next build` (`browserOriginals`).
  const browser: TurbopackRule | null = browserOriginals(phase)
    ? { condition: { all: ['foreign', 'browser'] }, loaders: [{ loader: loader ?? WEBPACK_LOADER, options: { target: 'browser', originals: true } satisfies ProbeLoaderOptions }] }
    : null;
  const ours: TurbopackRule[] = browser ? [...server, browser] : server;
  // Before Next.js 15's nested rule conditions a Turbopack build gets no rules from here, and its browser
  // build reads the files `probes instrument` changed on disk, before or during the build: said, with what
  // keeps them out of the browser.
  if (!turbopack && productionBuild(phase) && turbopackRequested()) {
    console.warn('[patchstack] dormant probes: before Next.js 16, `next build --turbopack` puts the files `probes instrument` changed in node_modules into the browser bundle. Run `patchstack-connect probes restore` before the build and `probes instrument` after it, or build with webpack.');
  }
  const rules: Record<string, TurbopackRule | TurbopackRule[]> = { ...(nextConfig.turbopack?.rules ?? {}) };
  // Rule conditions (`foreign`, `node`, `edge-light`) arrived in Next.js 16; an older config schema
  // refuses them, so older versions build with `--webpack` to get probes.
  // Next.js 15: the same rules, nested by condition. A rule the config already has for a glob cannot be
  // combined with them there, so that glob keeps it alone, and the build says so.
  const loadersOf = (rule: TurbopackRule | undefined) => (rule as { loaders: unknown[] } | undefined)?.loaders;
  const nestedRule = {
    foreign: {
      ...(server.length > 0 ? { node: { loaders: loadersOf(server[0]) }, 'edge-light': { loaders: loadersOf(server[1]) } } : {}),
      ...(browser ? { browser: { loaders: loadersOf(browser) } } : {}),
    },
  };
  const kept: string[] = [];
  for (const glob of turbopack && ours.length > 0 ? TURBOPACK_GLOBS : []) {
    const existing = rules[glob];
    if (nested) {
      if (existing === undefined) rules[glob] = nestedRule;
      else kept.push(glob);
      continue;
    }
    rules[glob] = existing === undefined ? ours : [...(Array.isArray(existing) ? existing : [existing]), ...ours];
  }
  if (kept.length > 0) {
    console.warn(`[patchstack] dormant probes: before Next.js 16, Turbopack takes one rule per file type, and the config has its own for ${kept.join(', ')}: those files get no probes from the build; build with webpack, or instrument with \`patchstack-connect probes instrument\` after the build.`);
  }
  // With either bundler, the build's own step adds the request seam to the compiled entries.
  const step = !off && (shared !== null || (buildCommand(phase) && compilesWithStep()));
  const bundle = bundleDependencies === true && nextConfig.bundlePagesRouterDependencies === undefined;
  const origins = allowedOriginsEnv(nextConfig);
  const turbopackRules = turbopack && ours.length > 0;
  // With probes off, the browser build's originals and nothing else.
  if (off) return { ...nextConfig, webpack, ...(turbopackRules ? { turbopack: { ...nextConfig.turbopack, rules } } : {}) };
  return {
    ...nextConfig,
    webpack,
    ...(turbopackRules
      ? {
          turbopack: {
            ...nextConfig.turbopack,
            rules,
            ...(shared ? { resolveAlias: { ...nextConfig.turbopack?.resolveAlias, [TURBOPACK_STUB]: shared.alias } } : {}),
          },
        }
      : {}),
    ...(step ? { compiler: { ...nextConfig.compiler, runAfterProductionCompile: afterCompile(nextConfig.compiler?.runAfterProductionCompile, shared?.records) } } : {}),
    // The probe map is not imported by anything, so Next.js's output tracing would leave it out of
    // standalone and serverless output: include it for every route. Before Next.js 15 the setting is
    // read under `experimental` only, and refused at the top level.
    ...(major > 0 && major < 15
      ? { experimental: { ...nextConfig.experimental, outputFileTracingIncludes: withTracedProbeMap(nextConfig.experimental?.outputFileTracingIncludes as Record<string, string[]> | undefined, nextConfig.distDir ?? '.next') } }
      : { outputFileTracingIncludes: withTracedProbeMap(nextConfig.outputFileTracingIncludes, nextConfig.distDir ?? '.next') }),
    ...(bundle ? { bundlePagesRouterDependencies: true } : {}),
    ...(Object.keys(origins).length > 0 ? { env: { ...nextConfig.env, ...origins } } : {}),
  };
}

/** Every route's traced files, plus the probe map and the starter the server build writes. */
function withTracedProbeMap(includes: Record<string, string[]> | undefined, distDir: string): Record<string, string[]> {
  const files = [DEFAULT_MANIFEST, STARTER_FILE].map((name) => `./${relative('.', join(distDir, 'server', 'chunks', name)).split(sep).join('/')}`);
  const all = includes?.['/**'] ?? [];
  return { ...includes, '/**': [...all, ...files.filter((file) => !all.includes(file))] };
}

/** The name instrumented modules import the shared stub by; the Turbopack config aliases it to the file. */
export const TURBOPACK_STUB = '@patchstack/connect/probes/turbopack-stub';

/**
 * Write the shared stub module for a Turbopack build whose output goes to `distDir`, and say where the
 * loaders leave probe names. The module installs the registry stub, then tells the runtime where the
 * probe map is: `<distDir>/server/chunks/`, found from the module's own `import.meta.url`, which
 * Turbopack resolves against wherever the output runs from. It lives in the plan cache folder, named by
 * its content, so builds into other folders do not share it.
 */
export function turbopackShared(distDir: string, cacheDir = defaultCacheDir()): { alias: string; records: string } {
  const project = process.cwd();
  const inChunks = (name: string) => relative(cacheDir, join(resolve(project, distDir), 'server', 'chunks', name)).split(sep).join('/');
  const guard = `typeof ${REGISTRY}=="object"&&${REGISTRY}&&${REGISTRY}.v===${REGISTRY_VERSION}`;
  // Built from a string, not `new URL(path, import.meta.url)`, which Turbopack would take for an asset to bundle.
  const at = (name: string) => `u.slice(0,u.lastIndexOf("/")+1)+${JSON.stringify(inChunks(name))}`;
  const source = `${STUB_SOURCE}\nvar u=import.meta.url;${guard}&&typeof u=="string"&&${REGISTRY}.u(${at(DEFAULT_MANIFEST)});\ntypeof u=="string"&&${startWith(at(STARTER_FILE))}\n`;
  const file = join(cacheDir, `turbopack-stub-${createHash('sha256').update(source).digest('hex').slice(0, 12)}.mjs`);
  if (!existsSync(file) || readFileSync(file, 'utf8') !== source) writeWhole(file, source);
  const alias = relative(project, file).split(sep).join('/');
  // A cache on another drive than the project (Windows) has no relative path: each module carries its own stub.
  if (isAbsolute(alias)) throw new Error('the cache folder is on another drive than the project');
  return { alias: alias.startsWith('.') ? alias : `./${alias}`, records: join(cacheDir, `turbopack-records-v${TRANSFORM_VERSION}`) };
}

/**
 * Chain Connect's steps after a `runAfterProductionCompile` the config already has: the request seam in the
 * compiled entries, and the probe map where the loaders left `records` for one.
 */
function afterCompile(previous: AfterCompile | undefined, records: string | undefined): AfterCompile {
  return async (context) => {
    if (typeof previous === 'function') await previous(context);
    const dist = isAbsolute(context.distDir) ? context.distDir : resolve(context.projectDir, context.distDir);
    if (records !== undefined) gatherProbeMap(join(dist, 'server'), records, context.projectDir);
    wrapNextEntries(join(dist, 'server'), instrumentationGuard(context.projectDir));
  };
}

/**
 * Write `<server>/chunks/patchstack-probes.json` from the records of the modules a Turbopack build
 * emitted: the keys come from the registrations in its output, so records left by earlier builds are
 * not carried. The starter for `project` goes beside it (`starter.ts`). A module registered without names
 * whose record is missing is reported: its probes would have no names, so no rule could target them.
 */
export function gatherProbeMap(server: string, records: string, project = process.cwd()): { modules: number; missing: string[] } {
  const keys = new Set<string>();
  const unnamed = new Set<string>();
  const traces: string[] = [];
  // Any registration flags: what they mean is the runtime's business, and a newer build sets more of them.
  const registration = new RegExp(`${REGISTRY}\\.r\\("(_?[0-9a-z]{10})",\\d+,"(?:[^"\\\\]|\\\\.)*",\\d+([,)])`, 'g');
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.nft.json')) traces.push(path);
      else if (/\.(c|m)?js$/.test(entry.name)) {
        for (const m of readFileSync(path, 'utf8').matchAll(registration)) {
          keys.add(m[1]!);
          if (m[2] === ')') unnamed.add(m[1]!);
        }
      }
    }
  };
  walk(server);
  const modules: Record<string, ProbeMapModule> = {};
  // The webpack plugin writes the map itself, under `next build --webpack` too: what it holds stands.
  let written: Record<string, ProbeMapModule> = {};
  try {
    written = (JSON.parse(readFileSync(join(server, 'chunks', DEFAULT_MANIFEST), 'utf8')) as { modules?: Record<string, ProbeMapModule> }).modules ?? {};
  } catch {
    // Not written yet: a Turbopack build.
  }
  const missing: string[] = [];
  for (const key of [...keys].sort()) {
    if (Object.hasOwn(written, key)) {
      modules[key] = written[key]!;
      continue;
    }
    try {
      modules[key] = JSON.parse(readFileSync(join(records, `${key}.json`), 'utf8')) as ProbeMapModule;
    } catch {
      if (unnamed.has(key)) missing.push(key);
    }
  }
  // Files `probes instrument` changed carry their own names, so they need no map, but the starter all the same.
  if (keys.size > 0) {
    const chunks = join(server, 'chunks');
    const beside: string[] = [];
    const write = (name: string, text: string) => {
      mkdirSync(chunks, { recursive: true });
      writeFileSync(join(chunks, name), text);
      beside.push(join(chunks, name));
    };
    if (Object.keys(modules).length > 0) write(DEFAULT_MANIFEST, JSON.stringify({ version: 2, transform: TRANSFORM_VERSION, modules }));
    const starter = starterSource([project], chunks, relative(chunks, project).split(sep).join('/') || '.');
    if (starter !== null) write(STARTER_FILE, starter);
    // Turbopack traced each route's files while it compiled, before these existed: list them in every
    // route's trace, so standalone and traced output carry them.
    for (const trace of traces) {
      try {
        const data = JSON.parse(readFileSync(trace, 'utf8')) as { files?: unknown };
        if (!Array.isArray(data.files)) continue;
        const listed = data.files;
        const entries = beside.map((one) => relative(dirname(trace), one).split(sep).join('/')).filter((entry) => !listed.includes(entry));
        if (entries.length === 0) continue;
        listed.push(...entries);
        writeFileSync(trace, JSON.stringify(data));
      } catch {
        // A trace that does not read is Next.js's to report.
      }
    }
  }
  if (missing.length > 0) {
    console.warn(`[patchstack] dormant probes: ${missing.length} instrumented modules have no probe names (their records are missing from ${records}); rules cannot target them by name. Rebuild without the build cache to restore them.`);
  }
  return { modules: Object.keys(modules).length, missing };
}
