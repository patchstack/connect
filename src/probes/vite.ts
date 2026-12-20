// Vite and Rollup plugin: instruments dependency code in server builds.
//
//   // vite.config.ts
//   import { patchstackProbes } from '@patchstack/connect/probes';
//   export default { plugins: [patchstackProbes()] };
//
// Only `vite build` is instrumented, and only code built for the server (SSR and server environments such as
// a Cloudflare Worker); under plain Rollup every build counts as a server build. A dependency Vite leaves
// external is not part of the build and gets no probes, so the plugin asks Vite to bundle the SSR build's
// dependencies (`ssr.noExternal: true`) unless the config already says what to bundle or
// `bundleDependencies` is false. Packages the config keeps external (`ssr.external`) stay external: load
// them through the Node load-time hooks or instrument them on disk.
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
import { ProbeBuildSession, probesDisabled, type ProbeBuildOptions, type ProbeMapModule, type ProbeTarget } from './build.js';

export interface ViteProbeOptions extends ProbeBuildOptions {
  /** Also instrument client builds. Off by default: probe rules run on the server. */
  client?: boolean;
  /** Where the server code runs. Default: `edge` for an environment that resolves `workerd`, `worker` or `edge-light`, or targets `webworker`; otherwise `node`. */
  target?: ProbeTarget;
  /**
   * Bundle the SSR build's dependencies so they get probes (`ssr.noExternal: true`). Default true, unless
   * the config sets `ssr.noExternal` itself. Set false for a server that must load its dependencies from
   * `node_modules` at run time, and use the load-time hooks or the on-disk path for them.
   */
  bundleDependencies?: boolean;
}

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
  config(config: UserConfigLike, env: { command?: string }): { ssr: { noExternal: true } } | null;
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
      if (probesDisabled() || options.bundleDependencies === false || env?.command !== 'build') return null;
      if (user?.ssr?.noExternal !== undefined) return null;
      return { ssr: { noExternal: true } };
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
      if (probesDisabled() || !isServer(this, transformOptions)) return null;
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

