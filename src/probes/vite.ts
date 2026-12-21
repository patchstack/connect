// Vite and Rollup plugin: instruments dependency code in server builds.
//
//   // vite.config.ts
//   import { patchstackProbes } from '@patchstack/connect/probes';
//   export default { plugins: [patchstackProbes()] };
//
// Only `vite build` is instrumented, and only code built for the server (SSR and server environments such as
// a Cloudflare Worker); under plain Rollup every build counts as a server build. The plugin never changes
// what the build bundles by default: a dependency Vite leaves external is not part of the build, and gets
// its probes where it is installed, from `probes instrument` (or the Node load-time hooks). With
// `bundleDependencies: true` it asks Vite to bundle the packages `include` lists, or the packages with
// published advisories, into the SSR build (`ssr.noExternal`), unless the config says what to bundle.
//
// A client build takes the originals of dependencies `probes instrument` changed on disk, so no probe
// reaches a browser bundle.
//
// Every output chunk's code starts with the probe registry stub, so every module can register its probes
// before it runs, and a Node build writes `patchstack-probes.json`, the map from probe globals to probe
// IDs, beside its output.
//
// Each environment of a multi-environment build (SSR, RSC, a worker) and each pass of a framework that
// builds twice keeps its own probe map. A module transforms to the same text in all of them, so a file
// bundled into two of them shares its probes when both load into one process.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ADVISORY_PACKAGES } from './advisory-packages.js';
import { ProbeBuildSession, probesDisabled, type ProbeBuildOptions, type ProbeMapModule, type ProbeTarget } from './build.js';
import { onDiskOriginal } from './disk.js';
import { includedPackageNames } from './include.js';

export interface ViteProbeOptions extends ProbeBuildOptions {
  /** Also instrument client builds. Off by default: probe rules run on the server. */
  client?: boolean;
  /** Where the server code runs. Default: `edge` for an environment that resolves `workerd`, `worker` or `edge-light`, or targets `webworker`; otherwise `node`. */
  target?: ProbeTarget;
  /**
   * Bundle the packages `include` lists (by default, those with published advisories, less the ORMs and
   * others that load parts of themselves by name at run time) into the SSR build so they get probes
   * (`ssr.noExternal`), unless the config sets `ssr.noExternal` itself. Default false: bundling changes how
   * a package loads (a package that finds its parts by name at run time, such as moment's locales, can
   * lose them), so it is the app's choice. External packages get probes from `probes instrument`.
   */
  bundleDependencies?: boolean;
}

/**
 * Packages with advisories that the default list leaves external: they load drivers, dialects or optional
 * parts by name at run time, which a bundle cannot follow. On a Node server `probes instrument` gives them
 * probes where they are installed; naming one in `include` bundles it anyway.
 */
// sharp loads a native addon beside its own files and mysql2 loads optional parts by name: neither bundles.
const KEEP_EXTERNAL = new Set(['mongoose', 'sequelize', '@mikro-orm/core', '@payloadcms/drizzle', 'protobufjs', 'jspdf', 'next-auth', '@adonisjs/bodyparser', 'sharp', 'mysql2']);

interface UserConfigLike {
  ssr?: { noExternal?: unknown };
}

interface EnvironmentLike {
  name?: string;
  config?: { consumer?: string; resolve?: { conditions?: string[] }; root?: string };
}

interface PluginContextLike {
  environment?: EnvironmentLike;
  emitFile?: (file: { type: 'asset'; fileName: string; source: string }) => unknown;
  getModuleIds?: () => IterableIterator<string>;
  getModuleInfo?: (id: string) => { meta?: Record<string, unknown> } | null;
}

interface ResolvedConfigLike {
  root?: string;
  ssr?: { target?: string };
  resolve?: { conditions?: string[] };
}

const META = 'patchstackProbes';

/** A Vite plugin, which is also a Rollup plugin. Typed structurally: Connect does not depend on either. */
export interface ProbePlugin {
  name: string;
  enforce: 'pre';
  apply: 'build';
  config(config: UserConfigLike, env: { command?: string }): { ssr: { noExternal: string[] } } | null;
  buildEnd(error?: unknown): void;
  configResolved(config: ResolvedConfigLike): void;
  buildStart(this: PluginContextLike): void;
  transform(
    this: PluginContextLike,
    code: string,
    id: string,
    options?: { ssr?: boolean },
  ): { code: string; map: unknown; meta: Record<string, unknown> } | null;
  intro(this: PluginContextLike): string;
  renderStart(this: PluginContextLike, output: { format?: string }): void;
  generateBundle(this: PluginContextLike): void;
  writeBundle(this: PluginContextLike, output: { dir?: string; file?: string }, bundle: Record<string, unknown>): void;
}

const EDGE_CONDITIONS = ['workerd', 'worker', 'edge-light'];

export function patchstackProbes(options: ViteProbeOptions = {}): ProbePlugin {
  const sessions = new Map<string, ProbeBuildSession>();
  // The packages this plugin asked Vite to bundle, if it did.
  let bundling: readonly string[] | null = null;
  const formats = new Map<string, 'esm' | 'cjs' | null>();
  let config: ResolvedConfigLike = {};
  const envKey = (ctx: PluginContextLike) => ctx.environment?.name ?? 'default';
  const isServer = (ctx: PluginContextLike, transformOptions?: { ssr?: boolean }) => {
    if (options.client === true) return true;
    if (transformOptions?.ssr === true) return true;
    const consumer = ctx.environment?.config?.consumer;
    if (consumer !== undefined) return consumer === 'server';
    return transformOptions?.ssr === undefined; // plain Rollup
  };
  const targetOf = (ctx: PluginContextLike): ProbeTarget => {
    if (options.target) return options.target;
    const consumer = ctx.environment?.config?.consumer;
    if (consumer === 'client') return 'browser';
    const conditions = ctx.environment?.config?.resolve?.conditions ?? config.resolve?.conditions ?? [];
    if (conditions.some((c) => EDGE_CONDITIONS.includes(c)) || config.ssr?.target === 'webworker') return 'edge';
    return 'node';
  };
  const session = (ctx: PluginContextLike) => {
    let s = sessions.get(envKey(ctx));
    if (!s) {
      s = new ProbeBuildSession(options, targetOf(ctx));
      sessions.set(envKey(ctx), s);
    }
    return s;
  };

  return {
    name: 'patchstack:probes',
    enforce: 'pre',
    apply: 'build',
    config(user, env) {
      if (probesDisabled() || options.bundleDependencies !== true || env?.command !== 'build') return null;
      if (user?.ssr?.noExternal !== undefined) return null;
      // Package names only: a file pattern or profile bundles its package. `*` keeps the default list.
      const include = Array.isArray(options.include) ? options.include : ['*'];
      bundling = [...new Set([...includedPackageNames(include), ...(include.includes('*') ? ADVISORY_PACKAGES.filter((name) => !KEEP_EXTERNAL.has(name)) : [])])];
      return { ssr: { noExternal: [...bundling] } };
    },
    buildEnd(error) {
      if (error && bundling) {
        console.warn('[patchstack] dormant probes: this build bundled dependencies the server build would otherwise load at run time; if that is what failed, pass `bundleDependencies: false` and give those packages probes at load time or on disk instead');
      }
    },
    configResolved(resolved) {
      config = resolved ?? {};
    },
    buildStart() {
      // A fresh map per build. In watch mode Rollup reuses the transformed output of unchanged modules; the
      // map is rebuilt from the module metadata at the end, so those keep their entries.
      sessions.delete(envKey(this));
      session(this);
    },
    transform(code, id, transformOptions) {
      if (probesDisabled()) return null;
      if (!isServer(this, transformOptions)) {
        // A dependency `probes instrument` changed on disk goes into a browser bundle as it was.
        if (!code.includes('__patchstack_probes') || !/[\\/]node_modules[\\/]/.test(id)) return null;
        const original = onDiskOriginal(id.split('?')[0]!);
        return original === null ? null : { code: original, map: null, meta: {} };
      }
      const s = session(this);
      const file = s.wants(id);
      if (!file) {
        s.adopt(id, code);
        return null;
      }
      const out = s.transform(code, file);
      return out ? { code: out.code, map: out.map ?? null, meta: { [META]: out.record } } : null;
    },
    renderStart(output) {
      formats.set(envKey(this), output?.format === 'cjs' || output?.format === 'commonjs' ? 'cjs' : output?.format === 'es' || output?.format === 'esm' || output?.format === 'module' ? 'esm' : null);
    },
    // `intro` rather than `banner`: it goes after a CommonJS chunk's 'use strict', which must stay first.
    intro() {
      const s = sessions.get(envKey(this));
      if (!s) return '';
      collect(this, s);
      return s.banner(formats.get(envKey(this)) ?? null);
    },
    generateBundle() {
      const s = sessions.get(envKey(this));
      if (!s) return;
      collect(this, s);
      const fileName = s.manifestName();
      if (!fileName || typeof this.emitFile !== 'function') return;
      this.emitFile({ type: 'asset', fileName, source: JSON.stringify(s.manifest()) });
    },
    writeBundle(output, bundle) {
      // Vite drops assets from server builds unless `build.ssrEmitAssets` is set, so write the map directly.
      const s = sessions.get(envKey(this));
      const fileName = s?.manifestName();
      if (!s || !fileName || fileName in bundle) return;
      const dir = output.dir ?? (output.file ? dirname(output.file) : null);
      if (!dir) return;
      const path = join(dir, fileName);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(s.manifest()));
    },
  };
}

/** Every instrumented module in the build, including those whose transform Rollup took from its cache. */
function collect(ctx: PluginContextLike, s: ProbeBuildSession): void {
  if (typeof ctx.getModuleIds !== 'function' || typeof ctx.getModuleInfo !== 'function') return;
  for (const id of ctx.getModuleIds()) {
    const record = ctx.getModuleInfo(id)?.meta?.[META] as [string, ProbeMapModule] | undefined;
    if (Array.isArray(record) && record.length === 2) s.add(record);
  }
}

