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
// its own copy of the stub and its names instead. Next.js server and edge builds go through webpack when
// built with `next build --webpack`.
//
// Builds for a browser target are left alone unless `client` is set: probe rules run on the server.
import { fileURLToPath } from 'node:url';
import { DEPENDENCY_SCRIPT, ProbeBuildSession, probesDisabled, prologueEnd, type ProbeBuildOptions, type ProbeMapModule, type ProbeTarget } from './build.js';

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
   * banner or collects a probe map (webpack 4).
   */
  standalone?: boolean;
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
    if (target === 'browser' && this.options.client !== true) return;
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

/**
 * Wrap a Next.js config so its server and edge webpack builds are instrumented. Client builds are left
 * alone. The edge build carries probe names inline and instruments the packages with known advisories
 * unless `include` says otherwise.
 */
export function withPatchstackProbes<T extends { webpack?: NextWebpack | null }>(nextConfig: T, options: WebpackProbeOptions = {}): T {
  const previous = nextConfig.webpack;
  const webpack: NextWebpack = (config, context) => {
    const out = (typeof previous === 'function' ? previous(config, context) : config) as typeof config;
    if (context.isServer) {
      const target: ProbeTarget = options.target ?? (context.nextRuntime === 'edge' ? 'edge' : 'node');
      (out.plugins ??= []).push(new PatchstackProbesWebpackPlugin({ ...options, target }));
    }
    return out;
  };
  return { ...nextConfig, webpack };
}
