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
// reaches a browser bundle. `patchstackProbeOriginals()` does only that, for an app that runs no server of
// its own but shares a node_modules another package instruments (a browser-only workspace package).
//
// Every output chunk's code starts with the probe registry stub, so every module can register its probes
// before it runs, and a Node build writes `patchstack-probes.json`, the map from probe globals to probe
// IDs, beside its output.
//
// Each environment of a multi-environment build (SSR, RSC, a worker) and each pass of a framework that
// builds twice keeps its own probe map. A module transforms to the same text in all of them, so a file
// bundled into two of them shares its probes when both load into one process.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ADVISORY_PACKAGES } from './advisory-packages.js';
import type { AdvisoryList } from './advisory-list.js';
import { ProbeBuildSession, advisoryListFor, probesDisabled, type ProbeBuildOptions, type ProbeMapModule, type ProbeTarget } from './build.js';
import { browserOriginal } from './disk.js';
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
  /** The project folder the advisory list is looked up for. Default: Vite's `root`, else the working directory. */
  advisoryRoot?: string;
}

/**
 * Packages with advisories that the default list leaves external: they load drivers, dialects or optional
 * parts by name at run time, which a bundle cannot follow. On a Node server `probes instrument` gives them
 * probes where they are installed; naming one in `include` bundles it anyway.
 */
// sharp loads a native addon beside its own files and mysql2 loads optional parts by name: neither bundles.
const KEEP_EXTERNAL = new Set(['mongoose', 'sequelize', '@mikro-orm/core', '@payloadcms/drizzle', 'protobufjs', 'jspdf', 'next-auth', '@adonisjs/bodyparser', 'sharp', 'mysql2']);

interface UserConfigLike {
  root?: string;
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
  /** `serve` under `vite dev`. */
  command?: string;
  /** Vite: `build.ssr` is set for a server build before the environment API. */
  build?: { ssr?: unknown };
  ssr?: { target?: string };
  resolve?: { conditions?: string[] };
}

const META = 'patchstackProbes';
// What a module's transform was made for: a build that reuses a cached module (Rollup's `cache`, a
// server build's cache handed to the browser build) transforms it again unless it was made the same way.
const BUILD_META = 'patchstackProbesBuild';

/** What `vite dev` is given so its dependency prebundling reads the originals: Rolldown's or esbuild's. */
interface DevConfig {
  optimizeDeps: { rolldownOptions: { plugins: unknown[] } } | { esbuildOptions: { plugins: unknown[] } };
}

/**
 * A Vite plugin, which is also a Rollup plugin, as a config sees it. Its hooks are left out: Connect depends
 * on neither, and hooks declared here would have to fit the types of every Vite version an app may have.
 */
export interface ProbePlugin {
  name: string;
  enforce: 'pre';
}

/** The hooks the plugin has, with what it reads of each argument. */
interface ProbePluginHooks extends ProbePlugin {
  config(
    this: { meta?: { rolldownVersion?: string } } | void,
    config: UserConfigLike,
    env: { command?: string },
  ): Promise<{ ssr: { noExternal: string[] } } | DevConfig | null>;
  buildEnd(error?: unknown): void;
  configResolved(config: ResolvedConfigLike): void;
  buildStart(this: PluginContextLike): Promise<void>;
  transform(
    this: PluginContextLike,
    code: string,
    id: string,
    options?: { ssr?: boolean },
  ): { code?: string; map?: unknown; meta: Record<string, unknown> } | null;
  shouldTransformCachedModule(this: PluginContextLike, module: { id: string; meta?: Record<string, unknown> }): boolean;
  intro(this: PluginContextLike, chunk?: { fileName?: string }): string;
  renderStart(this: PluginContextLike, output: { format?: string }): void;
  generateBundle(this: PluginContextLike): void;
  writeBundle(this: PluginContextLike, output: { dir?: string; file?: string }, bundle: Record<string, unknown>): void;
}

const EDGE_CONDITIONS = ['workerd', 'worker', 'edge-light'];

const DEPENDENCY_SCRIPT = /[\\/]node_modules[\\/].*\.(?:c|m)?js$/;
const ORIGINALS = 'patchstack:probes-originals';

/**
 * The original of a dependency file `probes instrument` changed on disk, or null for any other file.
 * Throws where the file carries probes and its original cannot be had (see `browserOriginal`).
 */
function originalOnDisk(file: string): string | null {
  let code: string;
  try {
    code = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  return code.includes('__patchstack_probes') ? browserOriginal(file, code) : null;
}

// `vite dev` prebundles the browser's dependencies from node_modules with Rolldown (Vite 8) or esbuild
// (before), outside any plugin's `transform`: these give that step the originals too.
const rolldownOriginals = {
  name: ORIGINALS,
  load(id: string) {
    const file = id.split('?')[0]!;
    if (!DEPENDENCY_SCRIPT.test(file)) return null;
    const original = originalOnDisk(file);
    return original === null ? null : { code: original };
  },
};
const esbuildOriginals = {
  name: ORIGINALS,
  setup(build: { onLoad(options: { filter: RegExp; namespace?: string }, fn: (args: { path: string }) => { contents: string; loader: 'js' } | undefined): void }) {
    build.onLoad({ filter: DEPENDENCY_SCRIPT, namespace: 'file' }, (args) => {
      const original = originalOnDisk(args.path);
      return original === null ? undefined : { contents: original, loader: 'js' };
    });
  },
};

export function patchstackProbes(options: ViteProbeOptions = {}): ProbePlugin {
  const sessions = new Map<string, ProbeBuildSession>();
  // The packages this plugin asked Vite to bundle, if it did.
  let bundling: readonly string[] | null = null;
  const formats = new Map<string, 'esm' | 'cjs' | null>();
  // The environments whose modules were collected for the output being written: `intro` runs once per
  // chunk, and collecting every module each time is quadratic in the chunks. Cleared per output and build.
  const collected = new Set<string>();
  let config: ResolvedConfigLike = {};
  // Under `vite dev` the plugin only keeps probes out of what the browser loads; the server side loads
  // what is on disk, as it did without the plugin.
  let serving = false;
  const envKey = (ctx: PluginContextLike) => ctx.environment?.name ?? 'default';
  const isServer = (ctx: PluginContextLike, transformOptions?: { ssr?: boolean }) => {
    if (options.client === true) return true;
    // Given for a browser build (Nuxt's client build): only ever the originals.
    if (options.target === 'browser') return false;
    if (transformOptions?.ssr === true) return true;
    const consumer = ctx.environment?.config?.consumer;
    if (consumer !== undefined) return consumer === 'server';
    if (transformOptions?.ssr === false) return false;
    // No flag (a cached module is judged before any transform): Vite says it in `build.ssr`; plain Rollup
    // has no build config and is a server build.
    if (config.build !== undefined) return Boolean(config.build.ssr);
    return true;
  };
  // The options that change what a transform makes. Functions are left out: they cannot be compared. So is
  // an explicit advisory list: every module's metadata carries this, and a list of thousands of packages
  // would make each one megabytes.
  const settings = JSON.stringify(options, (key, value) => (typeof value === 'function' || key === 'advisoryList' ? undefined : value));
  /** What a transform in this build, for this module's environment, is made for. */
  const buildKey = (ctx: PluginContextLike, transformOptions?: { ssr?: boolean }) => {
    const server = isServer(ctx, transformOptions);
    return JSON.stringify([server ? 'server' : 'browser', server ? targetOf(ctx) : null, probesDisabled(), settings]);
  };
  const targetOf = (ctx: PluginContextLike): ProbeTarget => {
    if (options.target) return options.target;
    const consumer = ctx.environment?.config?.consumer;
    if (consumer === 'client') return 'browser';
    const conditions = ctx.environment?.config?.resolve?.conditions ?? config.resolve?.conditions ?? [];
    if (conditions.some((c) => EDGE_CONDITIONS.includes(c)) || config.ssr?.target === 'webworker') return 'edge';
    return 'node';
  };
  // The advisory list, looked up once, at the first build that gets probes: a list that changes applies
  // from the next build or dev server this plugin starts in.
  let advisoryList: AdvisoryList | undefined = options.advisoryList;
  const list = async (root: string | undefined) => (advisoryList ??= await advisoryListFor(options, options.advisoryRoot ?? root ?? process.cwd()));
  const session = (ctx: PluginContextLike) => {
    let s = sessions.get(envKey(ctx));
    if (!s) {
      s = new ProbeBuildSession(advisoryList ? { ...options, advisoryList } : options, targetOf(ctx));
      sessions.set(envKey(ctx), s);
    }
    return s;
  };

  const hooks: ProbePluginHooks = {
    name: 'patchstack:probes',
    enforce: 'pre',
    async config(user, env) {
      serving = env?.command === 'serve';
      if (serving) {
        if (options.client === true) return null;
        const rolldown = typeof this?.meta?.rolldownVersion === 'string';
        return { optimizeDeps: rolldown ? { rolldownOptions: { plugins: [rolldownOriginals] } } : { esbuildOptions: { plugins: [esbuildOriginals] } } };
      }
      if (probesDisabled() || options.bundleDependencies !== true || env?.command !== 'build') return null;
      if (user?.ssr?.noExternal !== undefined) return null;
      // Package names only: a file pattern or profile bundles its package. `*` keeps the default list,
      // with the packages the advisory lookup added.
      const include = Array.isArray(options.include) ? options.include : ['*'];
      const added = include.includes('*') ? (await list(user?.root)).packages : [];
      bundling = [...new Set([...includedPackageNames(include), ...(include.includes('*') ? [...ADVISORY_PACKAGES, ...added].filter((name) => !KEEP_EXTERNAL.has(name)) : [])])];
      return { ssr: { noExternal: [...bundling] } };
    },
    buildEnd(error) {
      if (error && bundling) {
        console.warn('[patchstack] dormant probes: this build bundled dependencies the server build would otherwise load at run time; if that is what failed, pass `bundleDependencies: false` and give those packages probes at load time or on disk instead');
      }
    },
    configResolved(resolved) {
      config = resolved ?? {};
      if (config.command !== undefined) serving = config.command === 'serve';
    },
    async buildStart() {
      if (serving) return;
      // A fresh map per build. In watch mode Rollup reuses the transformed output of unchanged modules; the
      // map is rebuilt from the module metadata at the end, so those keep their entries.
      sessions.delete(envKey(this));
      collected.delete(envKey(this));
      // Only a build that gets probes looks the list up: never a client build.
      const consumer = this.environment?.config?.consumer;
      const server =
        options.client === true ||
        (options.target !== 'browser' && (consumer !== undefined ? consumer === 'server' : config.build === undefined || Boolean(config.build.ssr)));
      if (!probesDisabled() && server) await list(config.root);
      session(this);
    },
    // A module Rollup kept from an earlier build (its `cache`) is used as it is only where it was
    // transformed the same way: a server build's module, with probes in it, is made again for a browser
    // build, which takes the original.
    shouldTransformCachedModule({ meta }) {
      return meta?.[BUILD_META] !== buildKey(this);
    },
    transform(code, id, transformOptions) {
      if (serving) {
        if (isServer(this, transformOptions) || !code.includes('__patchstack_probes') || !/[\\/]node_modules[\\/]/.test(id)) return null;
        const original = browserOriginal(id.split('?')[0]!, code);
        return original === null ? null : { code: original, map: null, meta: {} };
      }
      // Every module is marked with what its transform was made for, the ones left as they are too.
      const made = { [BUILD_META]: buildKey(this, transformOptions) };
      if (!isServer(this, transformOptions)) {
        // A dependency `probes instrument` changed on disk goes into a browser bundle as it was, with
        // probes on or off: the files stay changed until `probes instrument` runs again.
        if (!code.includes('__patchstack_probes') || !/[\\/]node_modules[\\/]/.test(id)) return { meta: made };
        const original = browserOriginal(id.split('?')[0]!, code);
        return original === null ? { meta: made } : { code: original, map: null, meta: made };
      }
      if (probesDisabled()) return { meta: made };
      const s = session(this);
      const file = s.wants(id);
      if (!file) {
        s.adopt(id, code);
        return { meta: made };
      }
      const out = s.transform(code, file);
      return out ? { code: out.code, map: out.map ?? null, meta: { ...made, ...(out.record ? { [META]: out.record } : {}) } } : { meta: made };
    },
    renderStart(output) {
      collected.delete(envKey(this));
      formats.set(envKey(this), output?.format === 'cjs' || output?.format === 'commonjs' ? 'cjs' : output?.format === 'es' || output?.format === 'esm' || output?.format === 'module' ? 'esm' : null);
    },
    // `intro` rather than `banner`: it goes after a CommonJS chunk's 'use strict', which must stay first.
    intro(chunk) {
      const s = sessions.get(envKey(this));
      if (!s) return '';
      if (!collected.has(envKey(this))) {
        collect(this, s);
        collected.add(envKey(this));
      }
      return s.banner(formats.get(envKey(this)) ?? null, chunk?.fileName);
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
      if (isServer(this)) writeGuardRules(output, bundle);
      // Vite drops assets from server builds unless `build.ssrEmitAssets` is set, so write the map directly.
      const s = sessions.get(envKey(this));
      const fileName = s?.manifestName();
      const dir = output.dir ?? (output.file ? dirname(output.file) : null);
      if (!s || !dir) return;
      const starterName = s.starterName();
      const starter = starterName === null ? null : s.starter(options.advisoryRoot ?? config.root ?? process.cwd(), dir);
      if (starterName !== null && starter !== null) {
        mkdirSync(dirname(join(dir, starterName)), { recursive: true });
        writeFileSync(join(dir, starterName), starter);
      }
      if (!fileName || fileName in bundle) return;
      const path = join(dir, fileName);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(s.manifest()));
    },
  };
  return hooks;
}

/**
 * A Vite plugin that adds no probes: every module from node_modules that `probes instrument` changed on
 * disk is read as the original, by `vite build`, by `vite dev` and by its dependency prebundling, whatever
 * the environment. For an app whose code only ever runs in a browser, in a workspace where another
 * package's `probes instrument` changes the node_modules they share.
 */
export function patchstackProbeOriginals(): ProbePlugin {
  return { ...patchstackProbes({ target: 'browser' }), name: 'patchstack:probe-originals' };
}

/** How a guard that is an ES module finds its rules: a file beside the code, wherever a bundler puts that. */
const RULES_BESIDE = /new URL\(\s*["']\.\/rules\.json["']\s*,\s*import\.meta\.url\s*\)/;

/** Copy the rules file of a guard bundled into this server build beside the chunk the guard is in. */
function writeGuardRules(output: { dir?: string; file?: string }, bundle: Record<string, unknown>): void {
  const out = output.dir ?? (output.file ? dirname(output.file) : null);
  if (!out) return;
  for (const [fileName, chunk] of Object.entries(bundle)) {
    for (const id of (chunk as { moduleIds?: string[] }).moduleIds ?? []) {
      if (!/[\\/]patchstack[\\/][^\\/]+\.m?js$/.test(id) || /[\\/]node_modules[\\/]/.test(id)) continue;
      try {
        if (!RULES_BESIDE.test(readFileSync(id, 'utf8'))) continue;
        const rules = readFileSync(join(dirname(id), 'rules.json'));
        writeFileSync(join(out, dirname(fileName), 'rules.json'), rules);
      } catch {
        // No rules file beside the guard: it says so when it starts.
      }
    }
  }
}

/** Every instrumented module in the build, including those whose transform Rollup took from its cache. */
function collect(ctx: PluginContextLike, s: ProbeBuildSession): void {
  if (typeof ctx.getModuleIds !== 'function' || typeof ctx.getModuleInfo !== 'function') return;
  for (const id of ctx.getModuleIds()) {
    const record = ctx.getModuleInfo(id)?.meta?.[META] as [string, ProbeMapModule] | undefined;
    if (Array.isArray(record) && record.length === 2) s.add(record);
  }
}

