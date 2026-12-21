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
// them beside the output unbundled, where a build plugin cannot reach them, so the module asks Nitro to
// bundle them (`noExternals`) unless `bundleDependencies` is false; then load them through the Node
// load-time hooks or run `patchstack-connect probes instrument .output/server`.
//
// It also adds a runtime plugin (`@patchstack/connect/probes/nitro-runtime`) that runs each request as a
// probe request, so a probe rule blocks with 403 on every preset, edge and serverless included.
// `requestSeam: false` leaves it out.
import { probesDisabled } from './build.js';
import { patchstackProbes, type ViteProbeOptions } from './vite.js';

interface NitroLike {
  options: { node?: boolean; preset?: string; noExternals?: unknown; externals?: unknown; plugins?: string[] };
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
      if (requestSeam) {
        const plugins = Array.isArray(nitro.options.plugins) ? nitro.options.plugins : (nitro.options.plugins = []);
        if (!plugins.includes(NITRO_RUNTIME_PLUGIN)) plugins.push(NITRO_RUNTIME_PLUGIN);
      }
      // Only where the config says nothing about externals: an explicit `noExternals: false`, or packages
      // listed in `externals.external` (a native module such as sharp), are the config's to decide.
      const externals = nitro.options.externals as { external?: unknown[] } | undefined;
      const listed = Array.isArray(externals?.external) && externals.external.length > 0;
      if (!edge && buildOptions.bundleDependencies !== false && nitro.options.noExternals === undefined && !listed) nitro.options.noExternals = true;
      nitro.hooks.hook('rollup:before', (_nitro: unknown, config: { plugins?: unknown }) => {
        const plugin = patchstackProbes({ target: edge ? 'edge' : 'node', ...buildOptions, bundleDependencies: false });
        const plugins = config.plugins;
        if (Array.isArray(plugins)) plugins.push(plugin);
        else config.plugins = plugins ? [plugins, plugin] : [plugin];
      });
    },
  };
}

/** A Nuxt module: `modules: [patchstackProbesNuxt()]` in the Nuxt config. Only the Nitro server build gets probes. */
export function patchstackProbesNuxt(options: NitroProbeOptions = {}): (inline: unknown, nuxt: NuxtLike) => void {
  const nitroModule = patchstackProbesNitro(options);
  const module = (_inline: unknown, nuxt: NuxtLike) => {
    if (probesDisabled()) return;
    nuxt.hook('nitro:init', (nitro: NitroLike) => nitroModule.setup(nitro));
  };
  return Object.assign(module, { meta: { name: 'patchstack-probes' } });
}
