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
// `turbopack.rules` entry, in the self-contained form, since Turbopack has no hook for a stub either. It
// also asks Next.js to bundle Pages Router dependencies; packages listed in `serverExternalPackages` stay
// external and need the load-time hooks or `patchstack-connect probes instrument`.
//
// Builds for a browser target are left alone unless `client` is set: probe rules run on the server.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEPENDENCY_SCRIPT, ProbeBuildSession, probesDisabled, prologueEnd, type ProbeBuildOptions, type ProbeMapModule, type ProbeTarget } from './build.js';
import { instrumentedOnDisk } from './disk.js';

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
    output?: { module?: boolean; library?: { type?: string } };
    context?: string;
  };
  hooks: {
    thisCompilation: { tap(name: string, fn: (compilation: Compilation) => void): void };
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
  /** Where the output runs. Default: from webpack's `target` (`node…` → node, `webworker` → edge, else browser). */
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

  apply(compiler: Compiler): void {
    if (probesDisabled()) return;
    const target = this.options.target ?? targetOf(compiler.options.target);
    if (target === 'browser' && this.options.client !== true) {
      // A dependency `probes instrument` changed on disk goes into a browser bundle as it was.
      if (!instrumentedOnDisk(typeof compiler.options.context === 'string' ? compiler.options.context : undefined)) return;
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
    const loaderOptions: ProbeLoaderOptions = { ...build, target, ...(modern ? {} : { standalone: true }) };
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
          for (const module of compilation.modules) {
            const record = module.buildInfo?.[BUILD_INFO_KEY] as [string, ProbeMapModule] | undefined;
            if (Array.isArray(record) && record.length === 2) session.add(record);
            const adopted = module.buildInfo?.[`${BUILD_INFO_KEY}Adopted`] as Record<string, ProbeMapModule> | undefined;
            if (adopted && typeof adopted === 'object') for (const entry of Object.entries(adopted)) session.add(entry);
          }
          const banner = session.banner(format);
          if (!banner) return;
          for (const file of Object.keys(assets)) {
            if (!/\.(c|m)?js$/.test(file)) continue;
            compilation.updateAsset(file, (old) => {
              const text = String(old.source());
              const replaced = new ReplaceSource(old);
              replaced.insert(prologueEnd(text), `;${banner}`);
              return replaced;
            });
          }
          const manifest = session.manifestName();
          if (manifest) compilation.emitAsset(manifest, new RawSource(JSON.stringify(session.manifest())));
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
interface NextConfigLike {
  webpack?: NextWebpack | null;
  turbopack?: { rules?: Record<string, TurbopackRule | TurbopackRule[]> } & Record<string, unknown>;
  bundlePagesRouterDependencies?: boolean;
}

export interface NextProbeOptions extends WebpackProbeOptions {
  /**
   * Bundle Pages Router dependencies (`bundlePagesRouterDependencies`), so they pass through the build and
   * get probes. Default true unless the config sets it. Packages Next.js keeps external
   * (`serverExternalPackages` and its built-in list) are not bundled: load them through the Node hooks or
   * instrument them on disk (`patchstack-connect probes instrument`).
   */
  bundleDependencies?: boolean;
  /** Add the Turbopack loader rules. Default: when the installed Next.js is 16 or later. */
  turbopack?: boolean;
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

/** Extensions Turbopack rules are keyed by: one glob each. */
const TURBOPACK_GLOBS = ['*.js', '*.cjs', '*.mjs', '*.jsx', '*.ts', '*.cts', '*.mts', '*.tsx'];

/**
 * Wrap a Next.js config so its server and edge builds are instrumented, with webpack (`next build
 * --webpack`) or Turbopack (the default from Next.js 16). Client builds are left alone. The edge build
 * carries probe names inline and instruments the packages with known advisories unless `include` says
 * otherwise.
 *
 * Under Turbopack the loader runs in several worker processes and no plugin can add a chunk banner or
 * collect a probe map, so each module carries the registry stub and its own probe names. Probe globals
 * are named after each file's content, so every worker names a file's probes the same way.
 */
type NextConfigInput<T> = T | Promise<T> | ((...args: any[]) => T | Promise<T>);

export function withPatchstackProbes<T extends NextConfigLike>(nextConfig: T, options?: NextProbeOptions): T;
export function withPatchstackProbes<T extends NextConfigLike>(nextConfig: Promise<T>, options?: NextProbeOptions): Promise<T>;
export function withPatchstackProbes<T extends NextConfigLike, A extends unknown[]>(
  nextConfig: (...args: A) => T | Promise<T>,
  options?: NextProbeOptions,
): (...args: A) => T | Promise<T>;
export function withPatchstackProbes<T extends NextConfigLike>(nextConfig: NextConfigInput<T>, options: NextProbeOptions = {}): NextConfigInput<T> {
  if (probesDisabled()) return nextConfig;
  // A config can be a function of the phase (`(phase, { defaultConfig }) => config`), and either form
  // may be a promise: wrap what it gives, never copy the function or the promise itself.
  if (typeof nextConfig === 'function') {
    const configFor = nextConfig;
    return (...args: unknown[]) => {
      const out = configFor(...args);
      return isPromise(out) ? out.then((config) => wrapNextConfig(config, options)) : wrapNextConfig(out, options);
    };
  }
  if (isPromise(nextConfig)) return nextConfig.then((config) => wrapNextConfig(config, options));
  return wrapNextConfig(nextConfig, options);
}

function isPromise<T>(value: unknown): value is Promise<T> {
  return typeof (value as { then?: unknown } | null)?.then === 'function';
}

function wrapNextConfig<T extends NextConfigLike>(nextConfig: T, options: NextProbeOptions): T {
  if (nextConfig === null || typeof nextConfig !== 'object') return nextConfig;
  const { bundleDependencies, turbopack: _turbopack, ...pluginOptions } = options;
  const previous = nextConfig.webpack;
  const webpack: NextWebpack = (config, context) => {
    const out = (typeof previous === 'function' ? previous(config, context) : config) as typeof config;
    const target: ProbeTarget = context.isServer ? pluginOptions.target ?? (context.nextRuntime === 'edge' ? 'edge' : 'node') : 'browser';
    (out.plugins ??= []).push(new PatchstackProbesWebpackPlugin({ ...pluginOptions, target }));
    return out;
  };
  const { loader, client: _client, target, ...build } = pluginOptions;
  const turbopackLoader = (runtime: ProbeTarget) => ({
    loader: loader ?? WEBPACK_LOADER,
    options: { ...build, target: target ?? runtime, standalone: true } satisfies ProbeLoaderOptions,
  });
  // Dependencies only (`foreign`), on the server only: Node.js and the edge runtime each get their target.
  const ours: TurbopackRule[] = [
    { condition: { all: ['foreign', 'node'] }, loaders: [turbopackLoader('node')] },
    { condition: { all: ['foreign', 'edge-light'] }, loaders: [turbopackLoader('edge')] },
  ];
  // The browser gets the originals of dependencies `probes instrument` changed on disk. Only then: a
  // loader on every client dependency would slow the client build for nothing.
  if (instrumentedOnDisk()) {
    ours.push({ condition: { all: ['foreign', 'browser'] }, loaders: [{ loader: loader ?? WEBPACK_LOADER, options: { target: 'browser', originals: true } satisfies ProbeLoaderOptions }] });
  }
  const rules: Record<string, TurbopackRule | TurbopackRule[]> = { ...(nextConfig.turbopack?.rules ?? {}) };
  // Rule conditions (`foreign`, `node`, `edge-light`) arrived in Next.js 16; an older config schema
  // refuses them, so older versions build with `--webpack` to get probes.
  const turbopack = options.turbopack ?? nextMajor() >= 16;
  for (const glob of turbopack ? TURBOPACK_GLOBS : []) {
    const existing = rules[glob];
    rules[glob] = existing === undefined ? ours : [...(Array.isArray(existing) ? existing : [existing]), ...ours];
  }
  const bundle = bundleDependencies !== false && nextConfig.bundlePagesRouterDependencies === undefined;
  return {
    ...nextConfig,
    webpack,
    ...(turbopack ? { turbopack: { ...nextConfig.turbopack, rules } } : {}),
    ...(bundle ? { bundlePagesRouterDependencies: true } : {}),
  };
}
