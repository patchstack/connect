// Nitro and Nuxt: Nitro builds the server with its own Rollup, which never sees the app's Vite plugins.
//
//   // nuxt.config.ts                                   // nitro.config.ts
//   import { patchstackProbesNuxt } from               import { patchstackProbesNitro } from
//     '@patchstack/connect/probes';                       '@patchstack/connect/probes';
//   export default defineNuxtConfig({                  export default defineNitroConfig({
//     modules: [patchstackProbesNuxt()],                 modules: [patchstackProbesNitro()],
//   });                                                });
//
// The module adds the Rollup plugin to Nitro's server build. A preset that runs outside Node (Cloudflare,
// Vercel Edge, Netlify Edge, Deno) gets the edge target. Node presets trace their dependencies and copy
// them beside the output unbundled, where a build plugin cannot reach them: once the build is written, the
// module instruments that copy on disk (`.output/server/node_modules`), as `probes instrument` would. It
// never changes what Nitro bundles unless `bundleDependencies: true`, which sets `noExternals` where the
// config says nothing about externals (bundling breaks native packages such as sharp).
//
// It also adds a runtime plugin (`@patchstack/connect/probes/nitro-runtime`) that runs each request as a
// probe request, so a probe rule blocks with 403 on every preset, edge and serverless included.
// `requestSeam: false` leaves it out.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { advisoryListFor, probesDisabled } from './build.js';
import { instrumentOnDisk, type DiskProbeOptions } from './disk.js';
import { patchstackProbes, type ViteProbeOptions } from './vite.js';

interface NitroLike {
  options: { node?: boolean; preset?: string; rootDir?: string; noExternals?: unknown; externals?: unknown; plugins?: string[]; output?: { serverDir?: string } };
  hooks: { hook(name: string, fn: (...args: any[]) => unknown): unknown };
}

interface NuxtLike {
  hook(name: string, fn: (...args: any[]) => unknown): unknown;
}

export const NITRO_RUNTIME_PLUGIN = '@patchstack/connect/probes/nitro-runtime';

export interface NitroProbeOptions extends ViteProbeOptions {
  /** Add the runtime plugin that runs each request as a probe request. Default true. */
  requestSeam?: boolean;
}

/** A Nitro module: `modules: [patchstackProbesNitro()]` in the Nitro config. */
export function patchstackProbesNitro(options: NitroProbeOptions = {}): { name: string; setup(nitro: NitroLike): void } {
  const { requestSeam = true, ...buildOptions } = options;
  return {
    name: 'patchstack-probes',
    setup(nitro) {
      if (probesDisabled()) return;
      const edge = nitro.options.node === false;
      const root = typeof nitro.options.rootDir === 'string' ? nitro.options.rootDir : process.cwd();
      if (requestSeam) {
        const plugins = Array.isArray(nitro.options.plugins) ? nitro.options.plugins : (nitro.options.plugins = []);
        if (!plugins.includes(NITRO_RUNTIME_PLUGIN)) plugins.push(NITRO_RUNTIME_PLUGIN);
      }
      // Only where the config says nothing about externals: an explicit `noExternals: false`, or packages
      // listed in `externals.external` (a native module such as sharp), are the config's to decide.
      const externals = nitro.options.externals as { external?: unknown[] } | undefined;
      const listed = Array.isArray(externals?.external) && externals.external.length > 0;
      const bundle = !edge && buildOptions.bundleDependencies === true && nitro.options.noExternals === undefined && !listed;
      if (bundle) nitro.options.noExternals = true;
      // The traced dependencies Nitro copies beside the output, instrumented where they were written.
      if (!edge && !bundle) {
        nitro.hooks.hook('compiled', async () => {
          const serverDir = nitro.options.output?.serverDir;
          if (typeof serverDir !== 'string') return;
          const modules = join(serverDir, 'node_modules');
          if (!existsSync(modules)) return;
          // The list the Rollup build used: looked up once per process, for the project.
          const advisoryList = await advisoryListFor(buildOptions, root);
          try {
            const result = instrumentOnDisk(modules, { ...tracedOptions(buildOptions), advisoryList, starterFor: [root] });
            console.log(`[patchstack] dormant probes: instrumented ${result.instrumented} files of the server's traced dependencies`);
          } catch (error) {
            console.warn(`[patchstack] dormant probes: the server's traced dependencies were left without probes (${(error as Error)?.message ?? error}); run \`patchstack-connect probes instrument ${modules}\``);
          }
        });
      }
      nitro.hooks.hook('rollup:before', (_nitro: unknown, config: { plugins?: unknown }) => {
        const plugin = patchstackProbes({ target: edge ? 'edge' : 'node', ...buildOptions, bundleDependencies: false, advisoryRoot: root });
        const plugins = config.plugins;
        if (Array.isArray(plugins)) plugins.push(plugin);
        else config.plugins = plugins ? [plugins, plugin] : [plugin];
      });
    },
  };
}

/**
 * The options for the traced dependencies on disk, from the ones the bundled code is built with: a
 * package Nitro copies beside the output gets the same probes as one it bundles.
 */
export function tracedOptions(options: ViteProbeOptions): DiskProbeOptions {
  const { include, exclude, returnProbes, patchSites, trivialFunctions } = options;
  return {
    include: include === '*' ? '*' : Array.isArray(include) ? [...include] : ['*', 'profile:advisories', 'profile:nitro'],
    ...(exclude ? { exclude: [...exclude] } : {}),
    ...(returnProbes !== undefined ? { returnProbes: Array.isArray(returnProbes) ? [...returnProbes] : returnProbes } : {}),
    ...(patchSites !== undefined ? { patchSites: Array.isArray(patchSites) ? [...patchSites] : patchSites } : {}),
    ...(trivialFunctions !== undefined ? { trivialFunctions } : {}),
  };
}

/**
 * A Nuxt module: `modules: [patchstackProbesNuxt()]` in the Nuxt config. Only the Nitro server build gets
 * probes. Nuxt's Vite build for the browser gets the Vite plugin, which gives it the originals of the files
 * `probes instrument` changed on disk (in the app's node_modules or the workspace root's), with probes on
 * or off.
 */
export function patchstackProbesNuxt(options: NitroProbeOptions = {}): (inline: unknown, nuxt: NuxtLike) => void {
  const nitroModule = patchstackProbesNitro(options);
  const module = (_inline: unknown, nuxt: NuxtLike) => {
    nuxt.hook('vite:extendConfig', (config: { plugins?: unknown[] }, env?: { isClient?: boolean }) => {
      if (env?.isClient !== true) return;
      (config.plugins ??= []).push(patchstackProbes({ target: 'browser' }));
    });
    if (probesDisabled()) return;
    nuxt.hook('nitro:init', (nitro: NitroLike) => nitroModule.setup(nitro));
  };
  return Object.assign(module, { meta: { name: 'patchstack-probes' } });
}
